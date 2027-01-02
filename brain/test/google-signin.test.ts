import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDeps } from "@/lib/deps";
import { sha256 } from "@/lib/crypto";
import {
  completeGoogleSignIn,
  googleSignInEnabled,
  linkedGoogleSignIn,
  loginNotice,
  outcomeDestination,
  SIGNIN_COOKIE,
  SIGNIN_START_MAX,
  startGoogleSignIn,
  unlinkGoogleSignIn,
  verifySignInIdToken,
  type CodeExchange,
} from "@/lib/dashboard/google-signin";
import { accountNotice } from "@/lib/dashboard/account";
import { bouncePage } from "@/lib/dashboard/bounce";
import { SESSION_COOKIE } from "@/lib/dashboard/session";
import { endWebSession } from "@/lib/dashboard/web-device";
import { accountIdFor } from "@/lib/platform/connected-accounts";
import { globalKey } from "@/lib/platform/keys";
import { issueSession, liveSessionByHash, loadSession, revokeAllSessions, revokeSessionId, sessionHash, type LoadedSession } from "@/lib/platform/sessions";
import { SignInIdentityIndex, SignInLinkStore } from "@/lib/platform/signin-identities";
import { makeDeps, req, type TestDeps } from "./fakes";

/** Accounts A3, Google sign-in slice 1 (docs/WEBAPP.md §3.3): the owner links a Google account and signs in with it. */

const SECRET = "test-session-secret-0123456789abcdef";
const CLIENT = "client-123.apps.googleusercontent.com";

// The route's default code exchange goes through googleapis' OAuth2 client: fake it.
const google = vi.hoisted(() => ({ idToken: null as string | null, calls: [] as unknown[] }));
vi.mock("googleapis", () => ({
  google: {
    auth: {
      OAuth2: class {
        constructor(...args: unknown[]) {
          google.calls.push({ ctor: args });
        }
        async getToken(opts: unknown) {
          google.calls.push({ getToken: opts });
          return { tokens: { id_token: google.idToken, access_token: "at" } };
        }
      },
    },
  },
}));

beforeEach(() => {
  process.env.SESSION_SECRET = SECRET;
  process.env.GOOGLE_SIGNIN = "on";
  process.env.GOOGLE_CLIENT_ID = CLIENT;
  process.env.GOOGLE_CLIENT_SECRET = "client-secret";
  process.env.APP_URL = "https://app.example.com";
  google.idToken = null;
  google.calls = [];
});
afterEach(() => {
  for (const k of ["SESSION_SECRET", "GOOGLE_SIGNIN", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "APP_URL", "GOOGLE_SIGNIN_REDIRECT_URI"]) delete process.env[k];
  vi.restoreAllMocks();
  setDeps(null);
});

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
function idToken(deps: TestDeps, nonce: string, over: Record<string, unknown> = {}): string {
  const now = Math.floor(deps.clock().getTime() / 1000);
  return `${b64({ alg: "RS256" })}.${b64({ iss: "https://accounts.google.com", aud: CLIENT, sub: "1100001", email: "stimmel@example.com", email_verified: true, iat: now, exp: now + 3600, nonce, ...over })}.sig`;
}

async function setup(): Promise<{ deps: TestDeps; ownerId: string; session: LoadedSession }> {
  const deps = makeDeps();
  setDeps(deps);
  const ownerId = (await deps.tenants.ensureOwnerTenant()).id;
  const { session } = await issueSession(deps.kv, SECRET, { role: "owner", tenantId: ownerId, now: deps.clock() });
  return { deps, ownerId, session };
}

/** Starts a flow and returns what Google would hand back, plus the browser cookie value. */
async function begin(deps: TestDeps, opts: Parameters<typeof startGoogleSignIn>[1]) {
  const r = await startGoogleSignIn(deps, opts);
  if (!r.ok) throw new Error(`start failed: ${r.error}`);
  const url = new URL(r.url);
  return { url, state: url.searchParams.get("state")!, nonce: url.searchParams.get("nonce")!, browser: r.browser };
}
const exchangeFor =
  (token: string | null): CodeExchange =>
  async () =>
    token;
const q = (o: Record<string, string>) => new URLSearchParams(o);

async function linkOwner(deps: TestDeps, session: LoadedSession, over: Record<string, unknown> = {}) {
  const f = await begin(deps, { purpose: "link", session, ip: "1.1.1.1" });
  return completeGoogleSignIn(deps, { query: q({ state: f.state, code: "c" }), browser: f.browser }, exchangeFor(idToken(deps, f.nonce, over)));
}
async function signIn(deps: TestDeps, over: Record<string, unknown> = {}, next: string | null = null) {
  const f = await begin(deps, { purpose: "signin", next, ip: "2.2.2.2" });
  return completeGoogleSignIn(deps, { query: q({ state: f.state, code: "c" }), browser: f.browser }, exchangeFor(idToken(deps, f.nonce, over)));
}

describe("verifySignInIdToken", () => {
  const deps = makeDeps();
  const now = deps.clock().getTime();
  const ok = (over: Record<string, unknown> = {}, nonce = "n".repeat(43)) => verifySignInIdToken(idToken(deps, "n".repeat(43), over), CLIENT, nonce, now);

  it("accepts a well-formed token and returns sub + email", () => {
    expect(ok()).toEqual({ sub: "1100001", email: "stimmel@example.com", name: null });
    expect(ok({ iss: "accounts.google.com" })).not.toBeNull();
    expect(ok({ email_verified: "true" })).not.toBeNull();
    expect(ok({ aud: [CLIENT, "other"], azp: CLIENT })).not.toBeNull();
  });

  it.each([
    ["wrong issuer", { iss: "https://evil.example.com" }],
    ["wrong audience", { aud: "other-client" }],
    ["list audience without azp", { aud: [CLIENT, "other"] }],
    ["azp for someone else", { azp: "other-client" }],
    ["expired", { exp: Math.floor(now / 1000) - 3600 }],
    ["issued in the future", { iat: Math.floor(now / 1000) + 3600 }],
    ["missing iat", { iat: undefined }],
    ["unverified email", { email_verified: false }],
    ["missing email", { email: undefined }],
    ["bad sub", { sub: "a b" }],
    ["missing nonce", { nonce: undefined }],
  ])("refuses: %s", (_name, over) => {
    expect(ok(over)).toBeNull();
  });

  it("refuses a nonce that isn't ours, and malformed tokens", () => {
    expect(ok({}, "x".repeat(43))).toBeNull();
    expect(verifySignInIdToken(null, CLIENT, "n", now)).toBeNull();
    expect(verifySignInIdToken("a.b", CLIENT, "n", now)).toBeNull();
    expect(verifySignInIdToken("a.!!!.c", CLIENT, "n", now)).toBeNull();
    expect(verifySignInIdToken(`a.${Buffer.from("[1]").toString("base64url")}.c`, CLIENT, "n", now)).toBeNull();
  });
});

describe("start", () => {
  it("is off unless GOOGLE_SIGNIN=on and the client is configured", async () => {
    const { deps } = await setup();
    expect(googleSignInEnabled()).toBe(true);
    expect(googleSignInEnabled({ GOOGLE_SIGNIN: "on", GOOGLE_CLIENT_ID: "x" })).toBe(false);
    expect(googleSignInEnabled({ GOOGLE_SIGNIN: "yes", GOOGLE_CLIENT_ID: "x", GOOGLE_CLIENT_SECRET: "y" })).toBe(false);
    delete process.env.GOOGLE_SIGNIN;
    expect(await startGoogleSignIn(deps, { purpose: "signin", next: null, ip: "1" })).toEqual({ ok: false, error: "disabled" });
  });

  it("builds Google's URL with openid email profile, PKCE S256, state, nonce and the sign-in callback", async () => {
    const { deps } = await setup();
    const { url, state, nonce, browser } = await begin(deps, { purpose: "signin", next: "/dashboard/drafts", ip: "1" });
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const p = url.searchParams;
    expect(p.get("client_id")).toBe(CLIENT);
    expect(p.get("redirect_uri")).toBe("https://app.example.com/auth/google/callback");
    expect(p.get("response_type")).toBe("code");
    expect(p.get("scope")).toBe("openid email profile");
    expect(p.get("code_challenge_method")).toBe("S256");
    expect(p.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(p.get("prompt")).toBe("select_account");
    expect(p.has("access_type")).toBe(false);
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Stored under the hash of the state, with only the hash of the browser value.
    const raw = await deps.kv.get(globalKey("signin", sha256(state)));
    expect(raw).not.toBeNull();
    expect(raw).not.toContain(browser);
    expect(raw).not.toContain(state);
    expect(JSON.parse(raw!)).toMatchObject({ purpose: "signin", next: "/dashboard/drafts", session: null, tenantId: null, browser: sha256(browser) });
  });

  it("honours GOOGLE_SIGNIN_REDIRECT_URI and never stores an off-site next", async () => {
    const { deps } = await setup();
    process.env.GOOGLE_SIGNIN_REDIRECT_URI = "https://other.example.com/auth/google/callback";
    const { url, state } = await begin(deps, { purpose: "signin", next: "//evil.example.com/x", ip: "1" });
    expect(url.searchParams.get("redirect_uri")).toBe("https://other.example.com/auth/google/callback");
    expect(JSON.parse((await deps.kv.get(globalKey("signin", sha256(state))))!).next).toBe("/dashboard");
  });

  it("a next too long to keep falls back to the dashboard instead of failing", async () => {
    const { deps } = await setup();
    const { state } = await begin(deps, { purpose: "signin", next: `/dashboard/drafts?q=${"a".repeat(600)}`, ip: "1" });
    expect(JSON.parse((await deps.kv.get(globalKey("signin", sha256(state))))!).next).toBe("/dashboard");
  });

  it("limits starts per IP", async () => {
    const { deps } = await setup();
    for (let i = 0; i < SIGNIN_START_MAX; i++) expect((await startGoogleSignIn(deps, { purpose: "signin", next: null, ip: "9.9.9.9" })).ok).toBe(true);
    expect(await startGoogleSignIn(deps, { purpose: "signin", next: null, ip: "9.9.9.9" })).toEqual({ ok: false, error: "rate_limited" });
    expect((await startGoogleSignIn(deps, { purpose: "signin", next: null, ip: "8.8.8.8" })).ok).toBe(true);
  });

  it("a link flow records the starting session's hash and the owner tenant", async () => {
    const { deps, ownerId, session } = await setup();
    const { state } = await begin(deps, { purpose: "link", session, ip: "1" });
    const raw = (await deps.kv.get(globalKey("signin", sha256(state))))!;
    expect(JSON.parse(raw)).toMatchObject({ purpose: "link", session: sessionHash(session.nonce), tenantId: ownerId });
    expect(raw).not.toContain(session.nonce);
  });

  it("a link flow without an owner tenant record fails", async () => {
    const deps = makeDeps();
    const { session } = await issueSession(deps.kv, SECRET, { role: "owner", tenantId: null, now: deps.clock() });
    expect(await startGoogleSignIn(deps, { purpose: "link", session, ip: "1" })).toEqual({ ok: false, error: "failed" });
  });
});

describe("link, then sign in", () => {
  it("links the owner's Google account and then signs in with it as the owner", async () => {
    const { deps, ownerId, session } = await setup();
    expect(await linkOwner(deps, session)).toEqual({ kind: "linked" });
    const accountId = accountIdFor("1100001");
    expect(await new SignInIdentityIndex(deps.kv).lookup(accountId)).toEqual({ tenantId: ownerId });
    expect(await new SignInLinkStore(deps.kv, deps.tenant.prefix).get()).toMatchObject({ accountId, email: "stimmel@example.com" });
    expect(await linkedGoogleSignIn(deps)).toEqual({ email: "stimmel@example.com" });
    // Only the hash of the sub is stored anywhere.
    expect(JSON.stringify(await deps.kv.get(globalKey("ident", "google", accountId)))).not.toContain("1100001");

    const out = await signIn(deps, {}, "/dashboard/drafts");
    expect(out.kind).toBe("signed_in");
    if (out.kind !== "signed_in") return;
    expect(out.to).toBe("/dashboard/drafts");
    const loaded = await loadSession(deps.kv, out.session.value, SECRET, deps.clock());
    expect(loaded).toMatchObject({ role: "owner", tenantId: ownerId });
  });

  it("the sign-in and Gmail connector indexes stay separate", async () => {
    const { deps, session } = await setup();
    await linkOwner(deps, session);
    expect(await deps.kv.get(globalKey("ident", "gmail", accountIdFor("1100001")))).toBeNull();
  });

  it("an unlinked Google account is not_linked and gets no session", async () => {
    const { deps, session } = await setup();
    await linkOwner(deps, session);
    const before = Object.keys(await deps.kv.hgetall(globalKey("sess", "index", "owner"))).length;
    expect(await signIn(deps, { sub: "2200002", email: "someone@example.com" })).toEqual({ kind: "error", purpose: "signin", code: "not_linked" });
    expect(Object.keys(await deps.kv.hgetall(globalKey("sess", "index", "owner"))).length).toBe(before);
  });

  it("an identity entry naming a customer tenant doesn't sign in (customer sign-in is a later slice)", async () => {
    const { deps } = await setup();
    const customer = await deps.tenants.createCustomerTenant();
    await new SignInIdentityIndex(deps.kv).claim(accountIdFor("1100001"), customer.id);
    expect(await signIn(deps)).toMatchObject({ kind: "error", code: "not_linked" });
  });

  it("the global entry alone doesn't sign in: the tenant's own record must name the same account", async () => {
    const { deps, ownerId } = await setup();
    await new SignInIdentityIndex(deps.kv).claim(accountIdFor("1100001"), ownerId);
    expect(await signIn(deps)).toMatchObject({ code: "not_linked" });
    await new SignInLinkStore(deps.kv, deps.tenant.prefix).set({ accountId: accountIdFor("9999"), email: "x@example.com", linkedAt: deps.clock().toISOString() });
    expect(await signIn(deps)).toMatchObject({ code: "not_linked" });
  });

  it("an unreadable identity entry or link record fails closed", async () => {
    const { deps, session } = await setup();
    await linkOwner(deps, session);
    await deps.kv.set(globalKey("ident", "google", accountIdFor("1100001")), "{nope");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await signIn(deps)).toMatchObject({ code: "failed" });
    await deps.kv.del(globalKey("ident", "google", accountIdFor("1100001")));
    const { deps: d2, session: s2 } = await setup();
    await linkOwner(d2, s2);
    await d2.kv.set(`${d2.tenant.prefix}:settings:signin:google`, "{}");
    expect(await signIn(d2)).toMatchObject({ code: "failed" });
    expect(await linkedGoogleSignIn(d2)).toBe("unreadable");
  });

  it("refuses a nonce mismatch, a missing ID token and a failing exchange", async () => {
    const { deps } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const f1 = await begin(deps, { purpose: "signin", next: null, ip: "1" });
    expect(await completeGoogleSignIn(deps, { query: q({ state: f1.state, code: "c" }), browser: f1.browser }, exchangeFor(idToken(deps, "other-nonce-value-000000000000")))).toMatchObject({ code: "failed" });
    const f2 = await begin(deps, { purpose: "signin", next: null, ip: "1" });
    expect(await completeGoogleSignIn(deps, { query: q({ state: f2.state, code: "c" }), browser: f2.browser }, exchangeFor(null))).toMatchObject({ code: "failed" });
    const f3 = await begin(deps, { purpose: "signin", next: null, ip: "1" });
    const boom: CodeExchange = async () => {
      throw new Error("invalid_grant");
    };
    expect(await completeGoogleSignIn(deps, { query: q({ state: f3.state, code: "c" }), browser: f3.browser }, boom)).toMatchObject({ code: "failed" });
  });

  it("no SESSION_SECRET: no session", async () => {
    const { deps, session } = await setup();
    await linkOwner(deps, session);
    delete process.env.SESSION_SECRET;
    expect(await signIn(deps)).toMatchObject({ code: "failed" });
  });
});

describe("state and browser binding", () => {
  it("a state works once; a second callback is expired and never reaches Google", async () => {
    const { deps } = await setup();
    const f = await begin(deps, { purpose: "signin", next: null, ip: "1" });
    const exchange = vi.fn(exchangeFor(idToken(deps, f.nonce)));
    await completeGoogleSignIn(deps, { query: q({ state: f.state, code: "c" }), browser: f.browser }, exchange);
    expect(await completeGoogleSignIn(deps, { query: q({ state: f.state, code: "c" }), browser: f.browser }, exchange)).toEqual({ kind: "error", purpose: null, code: "expired" });
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it("states expire after 10 minutes", async () => {
    const { deps } = await setup();
    const f = await begin(deps, { purpose: "signin", next: null, ip: "1" });
    deps.setNow(new Date(deps.clock().getTime() + 601_000));
    expect(await completeGoogleSignIn(deps, { query: q({ state: f.state, code: "c" }), browser: f.browser }, exchangeFor(null))).toMatchObject({ code: "expired" });
  });

  it("another browser (missing or wrong cookie) is refused and the state is burned", async () => {
    const { deps, session } = await setup();
    await linkOwner(deps, session);
    const exchange = vi.fn(exchangeFor("never"));
    for (const browser of [undefined, "someone-elses-cookie"]) {
      const f = await begin(deps, { purpose: "signin", next: null, ip: "1" });
      expect(await completeGoogleSignIn(deps, { query: q({ state: f.state, code: "c" }), browser }, exchange)).toEqual({ kind: "error", purpose: "signin", code: "invalid" });
      expect(await deps.kv.get(globalKey("signin", sha256(f.state)))).toBeNull();
    }
    expect(exchange).not.toHaveBeenCalled();
  });

  it("Google's error (the person cancelled) burns the state", async () => {
    const { deps, session } = await setup();
    const g = await begin(deps, { purpose: "link", session, ip: "1" });
    const out = await completeGoogleSignIn(deps, { query: q({ state: g.state, error: "access_denied" }), browser: g.browser }, exchangeFor(null));
    expect(out).toEqual({ kind: "error", purpose: "link", code: "cancelled" });
    expect(await deps.kv.get(globalKey("signin", sha256(g.state)))).toBeNull();
  });

  it("missing state or code is invalid", async () => {
    const { deps } = await setup();
    expect(await completeGoogleSignIn(deps, { query: q({ code: "c" }), browser: "b" }, exchangeFor(null))).toEqual({ kind: "error", purpose: null, code: "invalid" });
    const f = await begin(deps, { purpose: "signin", next: null, ip: "1" });
    expect(await completeGoogleSignIn(deps, { query: q({ state: f.state }), browser: f.browser }, exchangeFor(null))).toMatchObject({ code: "invalid" });
  });

  it("turning GOOGLE_SIGNIN off mid-flow refuses the callback", async () => {
    const { deps } = await setup();
    const f = await begin(deps, { purpose: "signin", next: null, ip: "1" });
    delete process.env.GOOGLE_SIGNIN;
    expect(await completeGoogleSignIn(deps, { query: q({ state: f.state, code: "c" }), browser: f.browser }, exchangeFor(idToken(deps, f.nonce)))).toMatchObject({ code: "failed" });
  });
});

describe("linking rules", () => {
  it("a session signed out (or signed out everywhere) before Google answers can't link", async () => {
    const { deps, session } = await setup();
    const f = await begin(deps, { purpose: "link", session, ip: "1" });
    await revokeSessionId(deps.kv, session.nonce);
    expect(await completeGoogleSignIn(deps, { query: q({ state: f.state, code: "c" }), browser: f.browser }, exchangeFor(idToken(deps, f.nonce)))).toEqual({ kind: "error", purpose: "link", code: "session" });

    const { deps: d2, session: s2 } = await setup();
    const g = await begin(d2, { purpose: "link", session: s2, ip: "1" });
    d2.setNow(new Date(d2.clock().getTime() + 1000));
    await revokeAllSessions(d2.kv, { role: "owner" }, d2.clock());
    expect(await completeGoogleSignIn(d2, { query: q({ state: g.state, code: "c" }), browser: g.browser }, exchangeFor(idToken(d2, g.nonce)))).toMatchObject({ code: "session" });
    expect(await new SignInIdentityIndex(d2.kv).lookup(accountIdFor("1100001"))).toBeNull();
  });

  it("a browser signed out or revoked on the Devices screen (ended marker) before Google answers can't link", async () => {
    const { deps, session } = await setup();
    const f = await begin(deps, { purpose: "link", session, ip: "1" });
    await endWebSession(deps, session, { now: deps.clock() });
    // The record itself is still live: only the ended marker says no.
    await deps.kv.del(globalKey("sess", "revoked", sessionHash(session.nonce)));
    expect(await liveSessionByHash(deps.kv, sessionHash(session.nonce), deps.clock())).not.toBeNull();
    expect(await completeGoogleSignIn(deps, { query: q({ state: f.state, code: "c" }), browser: f.browser }, exchangeFor(idToken(deps, f.nonce)))).toMatchObject({ code: "session" });
    expect(await new SignInIdentityIndex(deps.kv).lookup(accountIdFor("1100001"))).toBeNull();
  });

  it("a concurrent link that rewrote the record wins; this one releases its claim", async () => {
    const { deps, ownerId, session } = await setup();
    const f = await begin(deps, { purpose: "link", session, ip: "1" });
    const links = new SignInLinkStore(deps.kv, deps.tenant.prefix);
    const realSet = deps.kv.set.bind(deps.kv);
    vi.spyOn(deps.kv, "set").mockImplementation(async (k, v, o) => {
      const r = await realSet(k, v, o);
      if (k.endsWith(":settings:signin:google")) await realSet(k, JSON.stringify({ accountId: accountIdFor("4400004"), email: "other@example.com", linkedAt: deps.clock().toISOString() }));
      return r;
    });
    expect(await completeGoogleSignIn(deps, { query: q({ state: f.state, code: "c" }), browser: f.browser }, exchangeFor(idToken(deps, f.nonce)))).toMatchObject({ code: "failed" });
    expect(await new SignInIdentityIndex(deps.kv).lookup(accountIdFor("1100001"))).toBeNull();
    expect((await links.get())?.accountId).toBe(accountIdFor("4400004"));
    expect(ownerId).toBeTruthy();
  });

  it("a non-active owner tenant record can't sign in", async () => {
    const { deps, ownerId, session } = await setup();
    await linkOwner(deps, session);
    const key = globalKey("tenant", ownerId);
    await deps.kv.set(key, JSON.stringify({ ...JSON.parse((await deps.kv.get(key))!), status: "deleting" }));
    expect(await signIn(deps)).toMatchObject({ code: "failed" });
  });

  it("a Google account another tenant holds is taken; nothing is written", async () => {
    const { deps, session } = await setup();
    const customer = await deps.tenants.createCustomerTenant();
    await new SignInIdentityIndex(deps.kv).claim(accountIdFor("1100001"), customer.id);
    expect(await linkOwner(deps, session)).toEqual({ kind: "error", purpose: "link", code: "taken" });
    expect(await new SignInLinkStore(deps.kv, deps.tenant.prefix).get()).toBeNull();
  });

  it("linking a different account releases the old one", async () => {
    const { deps, ownerId, session } = await setup();
    await linkOwner(deps, session);
    expect(await linkOwner(deps, session, { sub: "3300003", email: "new@example.com" })).toEqual({ kind: "linked" });
    const index = new SignInIdentityIndex(deps.kv);
    expect(await index.lookup(accountIdFor("1100001"))).toBeNull();
    expect(await index.lookup(accountIdFor("3300003"))).toEqual({ tenantId: ownerId });
    expect(await signIn(deps)).toMatchObject({ code: "not_linked" });
    expect((await signIn(deps, { sub: "3300003", email: "new@example.com" })).kind).toBe("signed_in");
  });

  it("relinking the same account is fine", async () => {
    const { deps, session } = await setup();
    await linkOwner(deps, session);
    expect(await linkOwner(deps, session)).toEqual({ kind: "linked" });
  });

  it("a failed record write releases a fresh claim", async () => {
    const { deps, session } = await setup();
    const f = await begin(deps, { purpose: "link", session, ip: "1" });
    const realSet = deps.kv.set.bind(deps.kv);
    vi.spyOn(deps.kv, "set").mockImplementation(async (k, v, o) => {
      if (k.endsWith(":settings:signin:google")) throw new Error("redis down");
      return realSet(k, v, o);
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await completeGoogleSignIn(deps, { query: q({ state: f.state, code: "c" }), browser: f.browser }, exchangeFor(idToken(deps, f.nonce)))).toMatchObject({ code: "failed" });
    expect(await new SignInIdentityIndex(deps.kv).lookup(accountIdFor("1100001"))).toBeNull();
  });
});

describe("unlink", () => {
  it("removes the global entry and the record; sign-in stops", async () => {
    const { deps, session } = await setup();
    await linkOwner(deps, session);
    expect(await unlinkGoogleSignIn(deps)).toBe("unlinked");
    expect(await new SignInIdentityIndex(deps.kv).lookup(accountIdFor("1100001"))).toBeNull();
    expect(await linkedGoogleSignIn(deps)).toBeNull();
    expect(await signIn(deps)).toMatchObject({ code: "not_linked" });
    expect(await unlinkGoogleSignIn(deps)).toBe("none");
  });

  it("an unreadable global entry leaves everything as it was", async () => {
    const { deps, session } = await setup();
    await linkOwner(deps, session);
    await deps.kv.set(globalKey("ident", "google", accountIdFor("1100001")), "{nope");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await unlinkGoogleSignIn(deps)).toBe("failed");
    expect(await linkedGoogleSignIn(deps)).toEqual({ email: "stimmel@example.com" });
  });

  it("never deletes another tenant's entry", async () => {
    const { deps, session } = await setup();
    await linkOwner(deps, session);
    const customer = await deps.tenants.createCustomerTenant();
    await deps.kv.set(globalKey("ident", "google", accountIdFor("1100001")), JSON.stringify({ tenantId: customer.id, at: 1 }));
    expect(await unlinkGoogleSignIn(deps)).toBe("unlinked");
    expect(await new SignInIdentityIndex(deps.kv).lookup(accountIdFor("1100001"))).toEqual({ tenantId: customer.id });
  });
});

describe("liveSessionByHash", () => {
  it("live, then revoked; cut off; expired; bad hash", async () => {
    const { deps, ownerId, session } = await setup();
    const h = sessionHash(session.nonce);
    expect(await liveSessionByHash(deps.kv, h, deps.clock())).toEqual({ role: "owner", tenantId: ownerId });
    await revokeSessionId(deps.kv, session.nonce);
    expect(await liveSessionByHash(deps.kv, h, deps.clock())).toBeNull();
    const b = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    deps.setNow(new Date(deps.clock().getTime() + 1000));
    await revokeAllSessions(deps.kv, { role: "owner" }, deps.clock());
    expect(await liveSessionByHash(deps.kv, sessionHash(b.session.nonce), deps.clock())).toBeNull();
    const c = await issueSession(deps.kv, SECRET, { now: new Date(deps.clock().getTime() + 1000) });
    expect(await liveSessionByHash(deps.kv, sessionHash(c.session.nonce), new Date(deps.clock().getTime() + 2000))).not.toBeNull();
    expect(await liveSessionByHash(deps.kv, sessionHash(c.session.nonce), new Date(deps.clock().getTime() + 91 * 86400_000))).toBeNull();
    expect(await liveSessionByHash(deps.kv, "nope", deps.clock())).toBeNull();
  });

  it("never slides the record", async () => {
    const { deps, session } = await setup();
    const key = globalKey("sess", sessionHash(session.nonce));
    const before = await deps.kv.get(key);
    await liveSessionByHash(deps.kv, sessionHash(session.nonce), new Date(deps.clock().getTime() + 5 * 86400_000));
    expect(await deps.kv.get(key)).toBe(before);
  });
});

describe("destinations and notices", () => {
  it("maps outcomes to fixed same-site paths", () => {
    expect(outcomeDestination({ kind: "linked" })).toBe("/dashboard/account?done=google_linked");
    expect(outcomeDestination({ kind: "error", purpose: "link", code: "taken" })).toBe("/dashboard/account?error=google_taken");
    expect(outcomeDestination({ kind: "error", purpose: "signin", code: "not_linked" })).toBe("/login?error=google_not_linked");
    expect(outcomeDestination({ kind: "error", purpose: null, code: "expired" })).toBe("/login?error=google_expired");
  });

  it("every code has a fixed text; unknown codes show nothing", () => {
    for (const c of ["not_linked", "cancelled", "expired", "invalid", "failed", "disabled", "rate_limited"]) expect(loginNotice(`google_${c}`)).toBeTruthy();
    for (const c of ["taken", "failed", "cancelled", "expired", "invalid", "session", "disabled", "rate_limited", "unlink"]) expect(accountNotice({ error: `google_${c}` })).toMatchObject({ tone: "danger" });
    for (const c of ["google_linked", "google_unlinked", "google_unlinked_none"]) expect(accountNotice({ done: c })).toMatchObject({ tone: "success" });
    expect(loginNotice("<script>")).toBeNull();
    expect(loginNotice("constructor")).toBeNull();
  });

  it("the bounce page only goes to same-site paths and escapes them", async () => {
    const page = bouncePage("/dashboard?a=1&b=\"2\"");
    const html = await page.text();
    expect(html).toContain('content="0;url=/dashboard?a=1&#38;b=&#34;2&#34;"');
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("cache-control")).toBe("no-store");
    for (const bad of ["https://evil.example.com", "//evil.example.com", "/\\evil.example.com"]) expect(await bouncePage(bad).text()).toContain("url=/login");
  });
});

describe("GET /auth/google/callback", () => {
  it("signs the owner in: sets the Strict session cookie, clears the binding cookie, bounces same-site", async () => {
    const { deps, ownerId, session } = await setup();
    await linkOwner(deps, session);
    const f = await begin(deps, { purpose: "signin", next: "/dashboard/devices", ip: "1" });
    google.idToken = idToken(deps, f.nonce);
    const { GET } = await import("@/app/auth/google/callback/route");
    const res = await GET(req("GET", `/auth/google/callback?state=${f.state}&code=abc`, { headers: { cookie: `${SIGNIN_COOKIE}=${f.browser}` } }));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("url=/dashboard/devices");
    const cookies = res.headers.getSetCookie();
    const sess = cookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`))!;
    expect(sess).toMatch(/SameSite=strict/i);
    expect(sess).toMatch(/Secure/);
    expect(sess).toMatch(/HttpOnly/);
    const value = decodeURIComponent(sess.split(";")[0]!.slice(SESSION_COOKIE.length + 1));
    expect(await loadSession(deps.kv, value, SECRET, deps.clock())).toMatchObject({ role: "owner", tenantId: ownerId });
    expect(cookies.find((c) => c.startsWith(`${SIGNIN_COOKIE}=`))).toMatch(/Max-Age=0/);
    // The default exchange sent our verifier and the sign-in redirect URI.
    expect(JSON.stringify(google.calls)).toContain("https://app.example.com/auth/google/callback");
    expect(google.calls.some((c) => (c as { getToken?: { codeVerifier?: string } }).getToken?.codeVerifier)).toBe(true);
  });

  it("an unlinked account sets no session cookie", async () => {
    const { deps } = await setup();
    const f = await begin(deps, { purpose: "signin", next: null, ip: "1" });
    google.idToken = idToken(deps, f.nonce);
    const { GET } = await import("@/app/auth/google/callback/route");
    const res = await GET(req("GET", `/auth/google/callback?state=${f.state}&code=abc`, { headers: { cookie: `${SIGNIN_COOKIE}=${f.browser}` } }));
    expect(await res.text()).toContain("url=/login?error=google_not_linked");
    expect(res.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(false);
  });
});
