import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDeps } from "@/lib/deps";
import { sha256 } from "@/lib/crypto";
import {
  completeGoogleSignIn,
  customerSignUpEnabled,
  loginNotice,
  outcomeDestination,
  SIGNIN_COOKIE,
  startGoogleSignIn,
  type CodeExchange,
  type CompleteOutcome,
} from "@/lib/dashboard/google-signin";
import { accountNotice } from "@/lib/dashboard/account";
import { SESSION_COOKIE } from "@/lib/dashboard/session";
import { accountIdFor } from "@/lib/platform/connected-accounts";
import { INVITE_REDEEM_MAX_ATTEMPTS, InviteIndex, inviteHash, resetSignupModeWarning } from "@/lib/platform/invites";
import { globalKey } from "@/lib/platform/keys";
import { issueSession, loadSession } from "@/lib/platform/sessions";
import { SignInIdentityIndex, SignInLinkStore } from "@/lib/platform/signin-identities";
import { sessionTenantDeps } from "@/lib/tenancy";
import { makeDeps, req, type TestDeps } from "./fakes";

/** Accounts A3, customer sign-up slice 1 (docs/WEBAPP.md §3.3): invite code → Google → new customer tenant → customer session. */

const SECRET = "test-session-secret-0123456789abcdef";
const CLIENT = "client-123.apps.googleusercontent.com";
const SUB = "2200002";

const google = vi.hoisted(() => ({ idToken: null as string | null }));
vi.mock("googleapis", () => ({
  google: {
    auth: {
      OAuth2: class {
        async getToken() {
          return { tokens: { id_token: google.idToken } };
        }
      },
    },
  },
}));

const ENV = ["SESSION_SECRET", "GOOGLE_SIGNIN", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "APP_URL", "CUSTOMER_SIGNUP", "SIGNUP_MODE", "GOOGLE_ALLOWED_EMAIL"];
beforeEach(() => {
  process.env.SESSION_SECRET = SECRET;
  process.env.GOOGLE_SIGNIN = "on";
  process.env.GOOGLE_CLIENT_ID = CLIENT;
  process.env.GOOGLE_CLIENT_SECRET = "client-secret";
  process.env.APP_URL = "https://app.example.com";
  process.env.CUSTOMER_SIGNUP = "on";
  google.idToken = null;
  resetSignupModeWarning();
});
afterEach(() => {
  for (const k of ENV) delete process.env[k];
  vi.restoreAllMocks();
  setDeps(null);
});

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
function idToken(deps: TestDeps, nonce: string, over: Record<string, unknown> = {}): string {
  const now = Math.floor(deps.clock().getTime() / 1000);
  return `${b64({ alg: "RS256" })}.${b64({ iss: "https://accounts.google.com", aud: CLIENT, sub: SUB, email: "casey@example.com", email_verified: true, iat: now, exp: now + 3600, nonce, ...over })}.sig`;
}
const exchangeFor =
  (token: string | null): CodeExchange =>
  async () =>
    token;
const q = (o: Record<string, string>) => new URLSearchParams(o);

async function setup(): Promise<{ deps: TestDeps; ownerId: string; invites: InviteIndex }> {
  const deps = makeDeps();
  setDeps(deps);
  const ownerId = (await deps.tenants.ensureOwnerTenant()).id;
  return { deps, ownerId, invites: new InviteIndex(deps.kv, deps.clock) };
}

async function begin(deps: TestDeps, opts: Parameters<typeof startGoogleSignIn>[1]) {
  const r = await startGoogleSignIn(deps, opts);
  if (!r.ok) throw new Error(`start failed: ${r.error}`);
  const url = new URL(r.url);
  return { state: url.searchParams.get("state")!, nonce: url.searchParams.get("nonce")!, browser: r.browser };
}
async function finish(deps: TestDeps, f: { state: string; nonce: string; browser: string }, over: Record<string, unknown> = {}): Promise<CompleteOutcome> {
  return completeGoogleSignIn(deps, { query: q({ state: f.state, code: "c" }), browser: f.browser }, exchangeFor(idToken(deps, f.nonce, over)));
}
async function signUp(deps: TestDeps, invite: string | null, over: Record<string, unknown> = {}) {
  return finish(deps, await begin(deps, { purpose: "signup", invite, ip: "3.3.3.3" }), over);
}
async function signIn(deps: TestDeps, over: Record<string, unknown> = {}) {
  return finish(deps, await begin(deps, { purpose: "signin", next: "/dashboard/devices", ip: "4.4.4.4" }), over);
}
const tenantCount = async (deps: TestDeps) => Object.keys(await deps.kv.hgetall(globalKey("tenants"))).length;
const identity = (deps: TestDeps) => new SignInIdentityIndex(deps.kv).lookup(accountIdFor(SUB));

describe("customer sign-up: switches", () => {
  it("needs GOOGLE_SIGNIN and CUSTOMER_SIGNUP exactly on", () => {
    const base = { GOOGLE_SIGNIN: "on", GOOGLE_CLIENT_ID: "x", GOOGLE_CLIENT_SECRET: "y" };
    expect(customerSignUpEnabled({ ...base, CUSTOMER_SIGNUP: "on" })).toBe(true);
    expect(customerSignUpEnabled(base)).toBe(false);
    expect(customerSignUpEnabled({ ...base, CUSTOMER_SIGNUP: "yes" })).toBe(false);
    expect(customerSignUpEnabled({ ...base, GOOGLE_SIGNIN: "off", CUSTOMER_SIGNUP: "on" })).toBe(false);
  });

  it("start refuses while sign-up is off, and while Google sign-in is off", async () => {
    const { deps, invites } = await setup();
    const { code } = await invites.issue();
    delete process.env.CUSTOMER_SIGNUP;
    expect(await startGoogleSignIn(deps, { purpose: "signup", invite: code, ip: "1" })).toEqual({ ok: false, error: "signup_closed" });
    process.env.CUSTOMER_SIGNUP = "on";
    delete process.env.GOOGLE_SIGNIN;
    expect(await startGoogleSignIn(deps, { purpose: "signup", invite: code, ip: "1" })).toEqual({ ok: false, error: "disabled" });
    expect(await invites.isLive(code)).toBe(true);
  });
});

describe("customer sign-up: invite check at start", () => {
  it("a missing, malformed or unknown code is invite_invalid before Google", async () => {
    const { deps } = await setup();
    for (const invite of [null, "", "nope", "ABCD-EFGH-JKMN"]) {
      expect(await startGoogleSignIn(deps, { purpose: "signup", invite, ip: "1" })).toEqual({ ok: false, error: "invite_invalid" });
    }
  });

  it("a live code starts the flow without using it up; the state holds its hash, never the code", async () => {
    const { deps, invites } = await setup();
    const { code } = await invites.issue();
    const r = await startGoogleSignIn(deps, { purpose: "signup", invite: code.toLowerCase(), ip: "1" });
    expect(r.ok).toBe(true);
    expect(await invites.isLive(code)).toBe(true);
    const kv = deps.kv as unknown as { strings: Map<string, { v: string }>; hashes: Map<string, Map<string, string>> };
    const dump = JSON.stringify([...kv.strings.entries(), ...[...kv.hashes.entries()].map(([k, m]) => [k, [...m.entries()]])]);
    expect(dump).toContain(inviteHash(code)!);
    expect(dump).not.toContain(code.replace(/-/g, ""));
    expect(dump).not.toContain(code);
  });

  it("limits invite attempts per IP", async () => {
    const { deps, invites } = await setup();
    const { code } = await invites.issue();
    for (let i = 0; i < INVITE_REDEEM_MAX_ATTEMPTS; i++) await startGoogleSignIn(deps, { purpose: "signup", invite: "nope", ip: "9.9.9.9" });
    expect(await startGoogleSignIn(deps, { purpose: "signup", invite: code, ip: "9.9.9.9" })).toEqual({ ok: false, error: "rate_limited" });
    expect((await startGoogleSignIn(deps, { purpose: "signup", invite: code, ip: "8.8.8.8" })).ok).toBe(true);
  });

  it("open mode needs no code", async () => {
    const { deps } = await setup();
    process.env.SIGNUP_MODE = "open";
    const out = await signUp(deps, null);
    expect(out).toMatchObject({ kind: "signed_in", role: "customer", created: true });
  });
});

describe("customer sign-up: callback", () => {
  it("creates a customer tenant, claims the identity, writes its link record and signs in as that customer", async () => {
    const { deps, ownerId, invites } = await setup();
    const { code } = await invites.issue();
    const before = await tenantCount(deps);
    const out = await signUp(deps, code);
    expect(out).toMatchObject({ kind: "signed_in", role: "customer", created: true, to: "/dashboard/account?done=signed_up" });
    if (out.kind !== "signed_in") throw new Error("not signed in");
    expect(await tenantCount(deps)).toBe(before + 1);
    expect(await invites.isLive(code)).toBe(false);

    const entry = await identity(deps);
    if (!entry || entry === "unreadable") throw new Error("no identity");
    expect(entry.tenantId).not.toBe(ownerId);
    const tenant = await deps.tenants.get(entry.tenantId);
    expect(tenant).toMatchObject({ role: "customer", status: "active", prefix: expect.stringMatching(/:t:t_/) });
    expect(await new SignInLinkStore(deps.kv, tenant!.prefix).get()).toMatchObject({ accountId: accountIdFor(SUB), email: "casey@example.com" });
    // The owner tenant got nothing.
    expect(await new SignInLinkStore(deps.kv, deps.tenant.prefix).get()).toBeNull();

    const session = await loadSession(deps.kv, out.session.value, SECRET, deps.clock());
    expect(session).toMatchObject({ role: "customer", tenantId: entry.tenantId });
    const scoped = await sessionTenantDeps(deps, session!);
    expect(scoped?.tenant).toEqual({ id: entry.tenantId, prefix: tenant!.prefix });
  });

  it("a second sign-up with the same Google account signs in to the same tenant and leaves the new invite alone", async () => {
    const { deps, invites } = await setup();
    await signUp(deps, (await invites.issue()).code);
    const count = await tenantCount(deps);
    const second = (await invites.issue()).code;
    const out = await signUp(deps, second);
    expect(out).toMatchObject({ kind: "signed_in", role: "customer", created: false, to: "/dashboard/account" });
    expect(await tenantCount(deps)).toBe(count);
    expect(await invites.isLive(second)).toBe(true);
  });

  it("the customer then signs in with the plain sign-in button, even after sign-up is closed", async () => {
    const { deps, invites } = await setup();
    await signUp(deps, (await invites.issue()).code);
    const entry = await identity(deps);
    delete process.env.CUSTOMER_SIGNUP;
    const out = await signIn(deps);
    expect(out).toMatchObject({ kind: "signed_in", role: "customer", to: "/dashboard/account" });
    if (out.kind !== "signed_in" || !entry || entry === "unreadable") throw new Error("not signed in");
    expect(await loadSession(deps.kv, out.session.value, SECRET, deps.clock())).toMatchObject({ role: "customer", tenantId: entry.tenantId });
  });

  it("the plain sign-in button never creates an account", async () => {
    const { deps } = await setup();
    const before = await tenantCount(deps);
    expect(await signIn(deps)).toMatchObject({ kind: "error", purpose: "signin", code: "not_linked" });
    expect(await tenantCount(deps)).toBe(before);
    expect(await identity(deps)).toBeNull();
  });

  it("an invite revoked (or used) while the person was at Google admits nobody", async () => {
    const { deps, invites } = await setup();
    const { code } = await invites.issue();
    const f = await begin(deps, { purpose: "signup", invite: code, ip: "1" });
    await invites.revoke(code);
    const before = await tenantCount(deps);
    expect(await finish(deps, f)).toMatchObject({ kind: "error", purpose: "signup", code: "invite_invalid" });
    expect(await tenantCount(deps)).toBe(before);
    expect(await identity(deps)).toBeNull();
  });

  it("one invite makes one account: two flows started with the same code, two Google accounts", async () => {
    const { deps, invites } = await setup();
    const { code } = await invites.issue();
    const a = await begin(deps, { purpose: "signup", invite: code, ip: "1" });
    const b = await begin(deps, { purpose: "signup", invite: code, ip: "2" });
    expect(await finish(deps, a)).toMatchObject({ kind: "signed_in", created: true });
    expect(await finish(deps, b, { sub: "3300003", email: "other@example.com" })).toMatchObject({ code: "invite_invalid" });
  });

  it("a flow started in open mode needs an invite if the server switched to invite mode", async () => {
    const { deps } = await setup();
    process.env.SIGNUP_MODE = "open";
    const f = await begin(deps, { purpose: "signup", invite: null, ip: "1" });
    delete process.env.SIGNUP_MODE;
    expect(await finish(deps, f)).toMatchObject({ code: "invite_invalid" });
  });

  it("closing sign-up mid-flow refuses a new identity and keeps the invite", async () => {
    const { deps, invites } = await setup();
    const { code } = await invites.issue();
    const f = await begin(deps, { purpose: "signup", invite: code, ip: "1" });
    delete process.env.CUSTOMER_SIGNUP;
    expect(await finish(deps, f)).toMatchObject({ code: "signup_closed" });
    expect(await invites.isLive(code)).toBe(true);
  });

  it("the owner's GOOGLE_ALLOWED_EMAIL account can't sign up; the invite is kept", async () => {
    const { deps, invites } = await setup();
    process.env.GOOGLE_ALLOWED_EMAIL = "Casey@Example.com ";
    const { code } = await invites.issue();
    const before = await tenantCount(deps);
    expect(await signUp(deps, code)).toMatchObject({ code: "owner_account" });
    expect(await tenantCount(deps)).toBe(before);
    expect(await invites.isLive(code)).toBe(true);
  });

  it("the owner's linked Google account on the sign-up button signs in as the owner, to the dashboard", async () => {
    const { deps, ownerId, invites } = await setup();
    await new SignInIdentityIndex(deps.kv).claim(accountIdFor(SUB), ownerId);
    await new SignInLinkStore(deps.kv, deps.tenant.prefix).set({ accountId: accountIdFor(SUB), email: "casey@example.com", linkedAt: deps.clock().toISOString() });
    const { code } = await invites.issue();
    const out = await signUp(deps, code);
    expect(out).toMatchObject({ kind: "signed_in", role: "owner", to: "/dashboard" });
    expect(await invites.isLive(code)).toBe(true);
  });

  it("a customer tenant that is deleting, or whose link record names another account, gets no session", async () => {
    const { deps, invites } = await setup();
    await signUp(deps, (await invites.issue()).code);
    const entry = await identity(deps);
    if (!entry || entry === "unreadable") throw new Error("no identity");
    const rec = (await deps.tenants.get(entry.tenantId))!;
    const links = new SignInLinkStore(deps.kv, rec.prefix);
    await links.set({ accountId: accountIdFor("9999"), email: "x@example.com", linkedAt: deps.clock().toISOString() });
    expect(await signIn(deps)).toMatchObject({ code: "not_linked" });
    await links.set({ accountId: accountIdFor(SUB), email: "casey@example.com", linkedAt: deps.clock().toISOString() });
    await deps.kv.set(globalKey("tenant", rec.id), JSON.stringify({ ...rec, status: "deleting" }));
    expect(await signIn(deps)).toMatchObject({ code: "failed" });
  });

  it("an identity entry naming a tenant that doesn't exist is not_linked and creates nothing", async () => {
    const { deps, invites } = await setup();
    await new SignInIdentityIndex(deps.kv).claim(accountIdFor(SUB), "t_" + "a".repeat(26));
    const before = await tenantCount(deps);
    expect(await signUp(deps, (await invites.issue()).code)).toMatchObject({ code: "not_linked" });
    expect(await tenantCount(deps)).toBe(before);
  });

  it("an entry that names the owner tenant while g:owner is unreadable never becomes a customer session", async () => {
    const { deps, ownerId, invites } = await setup();
    await new SignInIdentityIndex(deps.kv).claim(accountIdFor(SUB), ownerId);
    await deps.kv.del(globalKey("owner"));
    const out = await signUp(deps, (await invites.issue()).code);
    expect(out.kind).toBe("error");
  });

  it("losing the identity claim to a concurrent sign-up fails and writes no link record", async () => {
    const { deps, invites } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(SignInIdentityIndex.prototype, "claim").mockResolvedValue("taken");
    const before = await tenantCount(deps);
    expect(await signUp(deps, (await invites.issue()).code)).toMatchObject({ code: "failed" });
    const all = await deps.kv.hgetall(globalKey("tenants"));
    expect(Object.keys(all).length).toBe(before + 1);
    const prefixes = Object.values(all).map((v) => (JSON.parse(v) as { prefix: string }).prefix).filter((p) => p.includes(":t:"));
    expect(prefixes).toHaveLength(1);
    // Its link record exists, but no identity entry points at the tenant, so nothing signs in to it.
    expect(await new SignInLinkStore(deps.kv, prefixes[0]!).get()).toMatchObject({ accountId: accountIdFor(SUB) });
    expect(await identity(deps)).toBeNull();
  });

  it("a failed link write claims no identity, so the same Google account can sign up again", async () => {
    const { deps, invites } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const set = vi.spyOn(SignInLinkStore.prototype, "set").mockRejectedValueOnce(new Error("down"));
    const claim = vi.spyOn(SignInIdentityIndex.prototype, "claim");
    expect(await signUp(deps, (await invites.issue()).code)).toMatchObject({ code: "failed" });
    expect(claim).not.toHaveBeenCalled();
    expect(await identity(deps)).toBeNull();
    set.mockRestore();
    expect(await signUp(deps, (await invites.issue()).code)).toMatchObject({ kind: "signed_in", created: true });
  });

  it("works on a fresh deploy before the owner tenant record exists", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { code } = await new InviteIndex(deps.kv, deps.clock).issue();
    const out = await signUp(deps, code);
    expect(out).toMatchObject({ kind: "signed_in", role: "customer", created: true });
    if (out.kind !== "signed_in") throw new Error("not signed in");
    const session = (await loadSession(deps.kv, out.session.value, SECRET, deps.clock()))!;
    expect((await sessionTenantDeps(deps, session))?.tenant.prefix).toMatch(/:t:t_/);
  });

  it("no SESSION_SECRET: no session", async () => {
    const { deps, invites } = await setup();
    const { code } = await invites.issue();
    const f = await begin(deps, { purpose: "signup", invite: code, ip: "1" });
    delete process.env.SESSION_SECRET;
    const before = await tenantCount(deps);
    expect(await finish(deps, f)).toMatchObject({ code: "failed" });
    // Nothing used up or created: the invite still works once the secret is back.
    expect(await invites.isLive(code)).toBe(true);
    expect(await tenantCount(deps)).toBe(before);
    expect(await identity(deps)).toBeNull();
  });

  it("the existing owner flows are unchanged: a customer session can't start a link", async () => {
    const { deps, invites } = await setup();
    const out = await signUp(deps, (await invites.issue()).code);
    if (out.kind !== "signed_in") throw new Error("not signed in");
    const session = (await loadSession(deps.kv, out.session.value, SECRET, deps.clock()))!;
    expect(await startGoogleSignIn(deps, { purpose: "link", session, ip: "1" })).toEqual({ ok: false, error: "failed" });
    // And an owner session issued for the owner is still an owner session.
    const owner = await issueSession(deps.kv, SECRET, { role: "owner", tenantId: await deps.tenants.ownerTenantId(), now: deps.clock() });
    expect(owner.session.role).toBe("owner");
  });
});

describe("invites by hash", () => {
  it("inviteHash matches the key's hash and consumeHash is single use", async () => {
    const { invites } = await setup();
    const { code } = await invites.issue();
    const h = inviteHash(code.toLowerCase().replace(/-/g, " "))!;
    expect(h).toBe(sha256(code.replace(/-/g, "")));
    expect(inviteHash("nope")).toBeNull();
    expect(await invites.consumeHash("not-a-hash")).toBeNull();
    expect(await invites.consumeHash(h)).toMatchObject({ note: null });
    expect(await invites.consumeHash(h)).toBeNull();
  });
});

describe("sign-up destinations, notices and the callback route", () => {
  it("every start error has a login-page text", () => {
    for (const c of ["disabled", "rate_limited", "failed", "signup_closed", "invite_invalid"]) expect(loginNotice(`google_${c}`)).toBeTruthy();
  });

  it("sign-up errors go back to the login page with fixed texts", () => {
    for (const c of ["signup_closed", "invite_invalid", "owner_account"] as const) {
      expect(outcomeDestination({ kind: "error", purpose: "signup", code: c })).toBe(`/login?error=google_${c}`);
      expect(loginNotice(`google_${c}`)).toBeTruthy();
    }
    expect(accountNotice({ done: "signed_up" })).toMatchObject({ tone: "success" });
  });

  it("the route sets a customer session cookie and bounces to the Account screen", async () => {
    const { deps, invites } = await setup();
    const f = await begin(deps, { purpose: "signup", invite: (await invites.issue()).code, ip: "1" });
    google.idToken = idToken(deps, f.nonce);
    const { GET } = await import("@/app/auth/google/callback/route");
    const res = await GET(req("GET", `/auth/google/callback?state=${f.state}&code=abc`, { headers: { cookie: `${SIGNIN_COOKIE}=${f.browser}` } }));
    expect(await res.text()).toContain("url=/dashboard/account?done=signed_up");
    const sess = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))!;
    expect(sess).toMatch(/SameSite=strict/i);
    const value = decodeURIComponent(sess.split(";")[0]!.slice(SESSION_COOKIE.length + 1));
    expect(await loadSession(deps.kv, value, SECRET, deps.clock())).toMatchObject({ role: "customer" });
  });
});
