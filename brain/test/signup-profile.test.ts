import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDeps } from "@/lib/deps";
import { sha256 } from "@/lib/crypto";
import { completeGoogleSignIn, startGoogleSignIn, verifySignInIdToken, type CompleteOutcome } from "@/lib/dashboard/google-signin";
import { accountIdFor } from "@/lib/platform/connected-accounts";
import { InviteIndex, resetSignupModeWarning } from "@/lib/platform/invites";
import { globalKey } from "@/lib/platform/keys";
import { issueSession, loadSession } from "@/lib/platform/sessions";
import { SignInIdentityIndex, SignInLinkStore } from "@/lib/platform/signin-identities";
import { ProfileStore } from "@/lib/profile";
import { sessionTenantDeps } from "@/lib/tenancy";
import { browserTimeZone } from "@/app/(dashboard)/login/TimeZoneField";
import { makeDeps, type TestDeps } from "./fakes";

/** Accounts A3, profile at sign-up (docs/WEBAPP.md §3.3): Google name + browser time zone seed the new tenant's profile. */

const SECRET = "test-session-secret-0123456789abcdef";
const CLIENT = "client-123.apps.googleusercontent.com";
const SUB = "3300003";

vi.mock("googleapis", () => ({ google: { auth: { OAuth2: class {} } } }));

const ENV = ["SESSION_SECRET", "GOOGLE_SIGNIN", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "APP_URL", "CUSTOMER_SIGNUP", "SIGNUP_MODE", "OWNER_NAME", "OWNER_TIMEZONE"];
beforeEach(() => {
  process.env.SESSION_SECRET = SECRET;
  process.env.GOOGLE_SIGNIN = "on";
  process.env.GOOGLE_CLIENT_ID = CLIENT;
  process.env.GOOGLE_CLIENT_SECRET = "client-secret";
  process.env.APP_URL = "https://app.example.com";
  process.env.CUSTOMER_SIGNUP = "on";
  process.env.OWNER_NAME = "Stimmel";
  process.env.OWNER_TIMEZONE = "America/Denver";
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

async function setup() {
  const deps = makeDeps();
  setDeps(deps);
  await deps.tenants.ensureOwnerTenant();
  return { deps, invites: new InviteIndex(deps.kv, deps.clock) };
}

async function signUp(deps: TestDeps, opts: { timezone?: string | null; claims?: Record<string, unknown>; invite?: string }): Promise<CompleteOutcome> {
  const invite = opts.invite ?? (await new InviteIndex(deps.kv, deps.clock).issue()).code;
  const r = await startGoogleSignIn(deps, { purpose: "signup", invite, ip: "5.5.5.5", timezone: opts.timezone });
  if (!r.ok) throw new Error(`start failed: ${r.error}`);
  const url = new URL(r.url);
  const token = idToken(deps, url.searchParams.get("nonce")!, opts.claims);
  return completeGoogleSignIn(deps, { query: new URLSearchParams({ state: url.searchParams.get("state")!, code: "c" }), browser: r.browser }, async () => token);
}

async function newTenantProfile(deps: TestDeps) {
  const entry = await new SignInIdentityIndex(deps.kv).lookup(accountIdFor(SUB));
  if (!entry || entry === "unreadable") throw new Error("no identity");
  const tenant = await deps.tenants.get(entry.tenantId);
  const scoped = tenantScoped(deps, tenant!.prefix);
  return { tenant: tenant!, stored: await scoped.stored(), profile: await scoped.get() };
}
function tenantScoped(deps: TestDeps, prefix: string) {
  // The same defaults the tenant's own deps use (customer: not the g:owner tenant).
  return new ProfileStore(deps.kv, prefix, async () => "customer", deps.clock);
}

async function stateTimeZone(deps: TestDeps, url: string): Promise<unknown> {
  const raw = await deps.kv.get(globalKey("signin", sha256(new URL(url).searchParams.get("state")!)));
  return JSON.parse(raw!).timezone;
}

describe("verifySignInIdToken: name", () => {
  const deps = makeDeps();
  const now = deps.clock().getTime();
  const ok = (over: Record<string, unknown>) => verifySignInIdToken(idToken(deps, "n".repeat(43), over), CLIENT, "n".repeat(43), now);

  it("prefers given_name, falls back to name, and drops names the profile refuses", () => {
    expect(ok({ given_name: "Casey", name: "Casey Lee" })?.name).toBe("Casey");
    expect(ok({ name: "Casey Lee" })?.name).toBe("Casey Lee");
    expect(ok({ given_name: "{{OWNER_NAME}}", name: "Casey Lee" })?.name).toBe("Casey Lee");
    expect(ok({ given_name: "Ca\nsey" })?.name).toBeNull();
    expect(ok({ given_name: 42, name: ["x"] })?.name).toBeNull();
    expect(ok({ given_name: "x".repeat(61) })?.name).toBeNull();
    expect(ok({})?.name).toBeNull();
  });

  it("an unusable name never makes the token unusable", () => {
    expect(ok({ given_name: "<script>" })).toMatchObject({ sub: SUB, email: "casey@example.com", name: null });
  });
});

describe("sign-up seeds the new tenant's profile", () => {
  it("writes the Google given name and the browser's time zone", async () => {
    const { deps } = await setup();
    const out = await signUp(deps, { timezone: "Europe/Berlin", claims: { given_name: "Casey", name: "Casey Lee" } });
    expect(out).toMatchObject({ kind: "signed_in", role: "customer", created: true });
    const { stored, profile } = await newTenantProfile(deps);
    expect(stored).toEqual({ name: "Casey", timezone: "Europe/Berlin" });
    expect(profile).toEqual({ name: "Casey", timezone: "Europe/Berlin" });
  });

  it("the customer's own deps resolve the seeded profile, and the owner's profile is untouched", async () => {
    const { deps } = await setup();
    const out = await signUp(deps, { timezone: "Asia/Tokyo", claims: { given_name: "Casey" } });
    if (out.kind !== "signed_in") throw new Error("not signed in");
    const session = await loadSession(deps.kv, out.session.value, SECRET, deps.clock());
    const scoped = await sessionTenantDeps(deps, session!);
    expect(await scoped!.profile.get()).toEqual({ name: "Casey", timezone: "Asia/Tokyo" });
    expect(await deps.profile.stored()).toEqual({});
    expect(await deps.profile.get()).toEqual({ name: "Stimmel", timezone: "America/Denver" });
  });

  it("an unusable time zone is dropped at start (sign-up still works, zone stays UTC)", async () => {
    const { deps } = await setup();
    for (const tz of ["Mars/Olympus", "UTC\n", "../etc", "x".repeat(80)]) {
      const r = await startGoogleSignIn(deps, { purpose: "signup", invite: (await new InviteIndex(deps.kv, deps.clock).issue()).code, ip: "6", timezone: tz });
      if (!r.ok) throw new Error("start failed");
      expect(await stateTimeZone(deps, r.url)).toBeNull();
    }
    const out = await signUp(deps, { timezone: "Not/AZone", claims: { given_name: "Casey" } });
    expect(out).toMatchObject({ kind: "signed_in", created: true });
    const { stored, profile } = await newTenantProfile(deps);
    expect(stored).toEqual({ name: "Casey" });
    expect(profile).toEqual({ name: "Casey", timezone: "UTC" });
  });

  it("writes nothing when neither field is usable", async () => {
    const { deps } = await setup();
    const out = await signUp(deps, { timezone: null, claims: {} });
    expect(out).toMatchObject({ kind: "signed_in", created: true });
    const { tenant, profile } = await newTenantProfile(deps);
    expect(await deps.kv.get(`${tenant.prefix}:settings:profile`)).toBeNull();
    expect(profile).toEqual({ name: null, timezone: "UTC" });
  });

  it("a usable zone is kept in the sign-up state", async () => {
    const { deps } = await setup();
    const r = await startGoogleSignIn(deps, { purpose: "signup", invite: (await new InviteIndex(deps.kv, deps.clock).issue()).code, ip: "8", timezone: "Europe/Berlin" });
    if (!r.ok) throw new Error("start failed");
    expect(await stateTimeZone(deps, r.url)).toBe("Europe/Berlin");
  });

  it("the zone is canonicalized by the runtime", async () => {
    const { deps } = await setup();
    await signUp(deps, { timezone: "america/new_york" });
    const { stored } = await newTenantProfile(deps);
    expect(stored.timezone).toBe("America/New_York");
  });

  it("a failed profile write doesn't stop the sign-up", async () => {
    const { deps } = await setup();
    const set = deps.kv.set.bind(deps.kv);
    vi.spyOn(deps.kv, "set").mockImplementation(async (key, ...rest) => {
      if (key.endsWith(":settings:profile")) throw new Error("kv down");
      return set(key, ...rest);
    });
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const out = await signUp(deps, { timezone: "Europe/Berlin", claims: { given_name: "Casey" } });
    expect(out).toMatchObject({ kind: "signed_in", role: "customer", created: true });
    const logged = err.mock.calls.flat().join(" ");
    expect(logged).toContain("[signin] sign-up profile not saved");
    expect(logged).not.toContain("Casey");
    expect(logged).not.toContain("Europe/Berlin");
    vi.mocked(deps.kv.set).mockRestore();
    expect((await newTenantProfile(deps)).profile).toEqual({ name: null, timezone: "UTC" });
  });

  it("an existing customer signing in again keeps the profile they set", async () => {
    const { deps } = await setup();
    await signUp(deps, { timezone: "Europe/Berlin", claims: { given_name: "Casey" } });
    const { tenant } = await newTenantProfile(deps);
    await tenantScoped(deps, tenant.prefix).set({ name: "Case", timezone: "America/Chicago" });
    const again = await signUp(deps, { timezone: "Asia/Tokyo", claims: { given_name: "Someone Else" } });
    expect(again).toMatchObject({ kind: "signed_in", role: "customer", created: false });
    expect((await newTenantProfile(deps)).stored).toEqual({ name: "Case", timezone: "America/Chicago" });
  });

  it("a lost identity claim writes no profile for the unused tenant", async () => {
    const { deps } = await setup();
    vi.spyOn(SignInIdentityIndex.prototype, "claim").mockResolvedValue("taken");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const out = await signUp(deps, { timezone: "Europe/Berlin", claims: { given_name: "Casey" } });
    expect(out).toMatchObject({ kind: "error", code: "failed" });
    const tenants = Object.keys(await deps.kv.hgetall(globalKey("tenants")));
    let customers = 0;
    for (const id of tenants) {
      const t = await deps.tenants.get(id);
      if (t?.role !== "customer") continue;
      customers++;
      expect(await deps.kv.get(`${t.prefix}:settings:profile`)).toBeNull();
    }
    expect(customers).toBe(1);
  });

  it("sign-in and link flows never carry a time zone in their state", async () => {
    const { deps } = await setup();
    const r = await startGoogleSignIn(deps, { purpose: "signin", next: null, ip: "7" });
    if (!r.ok) throw new Error("start failed");
    expect(await stateTimeZone(deps, r.url)).toBeNull();
    const ownerId = (await deps.tenants.ownerTenantId())!;
    const { session } = await issueSession(deps.kv, SECRET, { role: "owner", tenantId: ownerId, now: deps.clock() });
    const link = await startGoogleSignIn(deps, { purpose: "link", session, ip: "7" });
    if (!link.ok) throw new Error("link start failed");
    expect(await stateTimeZone(deps, link.url)).toBeNull();
  });

  it("a sign-up state written before this release (no timezone key) still completes, with the Google name", async () => {
    const { deps } = await setup();
    const r = await startGoogleSignIn(deps, { purpose: "signup", invite: (await new InviteIndex(deps.kv, deps.clock).issue()).code, ip: "9", timezone: "Europe/Berlin" });
    if (!r.ok) throw new Error("start failed");
    const url = new URL(r.url);
    const key = globalKey("signin", sha256(url.searchParams.get("state")!));
    const old = JSON.parse((await deps.kv.get(key))!);
    delete old.timezone;
    await deps.kv.set(key, JSON.stringify(old));
    const token = idToken(deps, url.searchParams.get("nonce")!, { given_name: "Casey" });
    const out = await completeGoogleSignIn(deps, { query: new URLSearchParams({ state: url.searchParams.get("state")!, code: "c" }), browser: r.browser }, async () => token);
    expect(out).toMatchObject({ kind: "signed_in", role: "customer", created: true });
    expect((await newTenantProfile(deps)).stored).toEqual({ name: "Casey" });
  });

  it("the owner's linked Google account on the sign-up button signs in as owner and leaves the owner's profile alone", async () => {
    const { deps } = await setup();
    const ownerId = (await deps.tenants.ownerTenantId())!;
    await new SignInIdentityIndex(deps.kv).claim(accountIdFor(SUB), ownerId);
    await new SignInLinkStore(deps.kv, deps.tenant.prefix).set({ accountId: accountIdFor(SUB), email: "casey@example.com", linkedAt: deps.clock().toISOString() });
    const out = await signUp(deps, { timezone: "Asia/Tokyo", claims: { given_name: "Someone" } });
    expect(out).toMatchObject({ kind: "signed_in", role: "owner", created: false });
    expect(await deps.profile.stored()).toEqual({});
  });
});

describe("login page time zone field", () => {
  it("reads the browser's zone, or nothing when Intl fails", () => {
    expect(browserTimeZone()).toMatch(/^[A-Za-z]/);
    const spy = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(() => {
      throw new Error("no Intl");
    });
    expect(browserTimeZone()).toBe("");
    spy.mockRestore();
  });
});
