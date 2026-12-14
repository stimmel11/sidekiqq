import { randomBytes } from "node:crypto";
import { google } from "googleapis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDeps, setDeps, type Deps } from "@/lib/deps";
import { completeConnect } from "@/lib/connecting";
import { sha256 } from "@/lib/crypto";
import { globalKey } from "@/lib/platform/keys";
import { issueOAuthState } from "@/lib/platform/connect-legs";
import { accountIdFor, ConnectedAccountIndex, ORPHAN_MIN_AGE_MS } from "@/lib/platform/connected-accounts";
import { customerTenantDeps, ownerTenantDeps } from "@/lib/tenancy";
import { googleIdTokenSubject, googleOAuth } from "@/lib/connectors/google/oauth";
import { CONNECT_RESULT_TEXT, isConnectResultCode } from "@/lib/connectors/oauth";
import { disconnect } from "@/lib/connectors/manage";
import { GET as callbackGet } from "@/app/api/connections/[connectorId]/callback/route";
import { GET as googleCallbackGet } from "@/app/api/google/callback/route";
import { fakeGoogleIdToken, makeDeps, req, type TestDeps } from "./fakes";

/**
 * Accounts A3-ii (docs/WEBAPP.md §3.4): one Google account may be connected to one tenant only,
 * keyed by its `sub` (`g:ident:gmail:<sha256(sub)>`), so a customer can't attach someone else's
 * mailbox through a browser that is still signed in to it.
 */

const VERIFIER = "verifier-abcdefghijklmnopqrstuvwxyz-0123456789";
const CID = "cid.apps.googleusercontent.com";
const P = (connectorId: string) => ({ params: Promise.resolve({ connectorId }) });

beforeEach(() => {
  process.env.GOOGLE_CLIENT_ID = CID;
  process.env.GOOGLE_CLIENT_SECRET = "csecret";
  process.env.APP_URL = "https://brain.example.com";
  process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
});
afterEach(() => {
  for (const k of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "APP_URL", "TOKEN_ENCRYPTION_KEY", "GOOGLE_ALLOWED_EMAIL"]) delete process.env[k];
  setDeps(null);
  vi.restoreAllMocks();
});

type FakeTokens = { refresh_token?: string; scope?: string; id_token?: string };

/** Fakes Google's token exchange and Gmail profile: the next callbacks sign in as `email`. */
function signInAs(email: string, tokens: FakeTokens = { refresh_token: `rt-${email}`, scope: "openid email", id_token: fakeGoogleIdToken(email) }) {
  vi.spyOn(google.auth.OAuth2.prototype, "getToken").mockImplementation((async () => ({ tokens })) as never);
  vi.spyOn(google, "gmail").mockReturnValue({ users: { getProfile: async () => ({ data: { emailAddress: email } }) } } as never);
  vi.spyOn(google.auth.OAuth2.prototype, "revokeToken").mockImplementation((async () => ({})) as never);
}

/** Through the real callback leg (`completeConnect`), which hands the flow the platform base. */
async function connect(d: Deps): Promise<string> {
  const state = await issueOAuthState(d, "google", VERIFIER);
  return (await completeConnect(getDeps(), "google", new URLSearchParams({ code: "c", state }))).code;
}

async function setup() {
  const deps = makeDeps();
  setDeps(deps);
  await deps.tenants.ensureOwnerTenant();
  const a = customerTenantDeps(deps, await deps.tenants.createCustomerTenant());
  const b = customerTenantDeps(deps, await deps.tenants.createCustomerTenant());
  return { deps, a, b };
}

const T1 = `t_${"a".repeat(26)}`;
const T2 = `t_${"b".repeat(26)}`;
const subOf = (email: string) => `sub-${email.toLowerCase().replace(/[^a-z0-9]/g, "_")}`;
const identKey = (email: string) => globalKey("ident", "gmail", sha256(subOf(email)));

describe("ConnectedAccountIndex", () => {
  it("stores only the sub's hash, naming the tenant, with no expiry", async () => {
    const deps: TestDeps = makeDeps();
    const index = new ConnectedAccountIndex(deps.kv, "gmail");
    const id = accountIdFor("1234567890");
    expect(id).toBe(sha256("1234567890"));
    expect(await index.claim(id, T1)).toEqual({ kind: "claimed", fresh: true });
    const raw = await deps.kv.get(globalKey("ident", "gmail", id));
    expect(JSON.parse(raw!)).toEqual({ tenantId: T1, at: expect.any(Number) });
    expect(raw).not.toContain("1234567890");
    expect((await index.holder(id))?.tenantId).toBe(T1);
  });

  it("the holder may claim again (not fresh); another tenant is refused", async () => {
    const deps = makeDeps();
    const index = new ConnectedAccountIndex(deps.kv, "gmail");
    const id = accountIdFor("42");
    await index.claim(id, T1);
    expect(await index.claim(id, T1)).toEqual({ kind: "claimed", fresh: false });
    expect(await index.claim(id, T2)).toEqual({ kind: "taken" });
    expect((await index.holder(id))?.tenantId).toBe(T1);
  });

  it("release drops only the releasing tenant's own entry", async () => {
    const deps = makeDeps();
    const index = new ConnectedAccountIndex(deps.kv, "gmail");
    const id = accountIdFor("42");
    await index.claim(id, T1);
    await index.release(id, T2);
    expect((await index.holder(id))?.tenantId).toBe(T1);
    await index.release(id, T1);
    expect(await index.holder(id)).toBeNull();
    expect(await index.claim(id, T2)).toEqual({ kind: "claimed", fresh: true });
  });

  it("an unreadable entry refuses every claim (it may hide another tenant) and is never released", async () => {
    const deps = makeDeps();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const index = new ConnectedAccountIndex(deps.kv, "gmail");
    const id = accountIdFor("42");
    await deps.kv.set(globalKey("ident", "gmail", id), "{corrupt");
    expect(await index.claim(id, T1)).toEqual({ kind: "taken" });
    await index.release(id, T1);
    expect(await deps.kv.get(globalKey("ident", "gmail", id))).toBe("{corrupt");
  });

  it("rejects malformed account and tenant ids", async () => {
    const index = new ConnectedAccountIndex(makeDeps().kv, "gmail");
    await expect(index.claim("not-a-hash", T1)).rejects.toThrow();
    await expect(index.claim(accountIdFor("42"), "Bad Tenant!")).rejects.toThrow();
    expect(() => accountIdFor("")).toThrow();
  });
});

describe("googleIdTokenSubject", () => {
  const now = Date.parse("2026-12-13T00:00:00Z");
  it("returns the sub of a well-formed token for this client", () => {
    expect(googleIdTokenSubject(fakeGoogleIdToken("a@x.com", { sub: "1099" }), CID, now)).toBe("1099");
    expect(googleIdTokenSubject(fakeGoogleIdToken("a@x.com", { sub: "1099", iss: "accounts.google.com" }), CID, now)).toBe("1099");
  });
  it("refuses a missing, malformed, foreign, mis-addressed or expired token", () => {
    expect(googleIdTokenSubject(undefined, CID, now)).toBeNull();
    expect(googleIdTokenSubject(null, CID, now)).toBeNull();
    expect(googleIdTokenSubject("abc", CID, now)).toBeNull();
    expect(googleIdTokenSubject("a.%%%.c", CID, now)).toBeNull();
    expect(googleIdTokenSubject(`a.${Buffer.from("[1]").toString("base64url")}.c`, CID, now)).toBeNull();
    expect(googleIdTokenSubject(fakeGoogleIdToken("a@x.com", { iss: "https://evil.example" }), CID, now)).toBeNull();
    expect(googleIdTokenSubject(fakeGoogleIdToken("a@x.com", { aud: "other-client" }), CID, now)).toBeNull();
    expect(googleIdTokenSubject(fakeGoogleIdToken("a@x.com", { exp: now / 1000 - 3600 }), CID, now)).toBeNull();
    expect(googleIdTokenSubject(fakeGoogleIdToken("a@x.com", { sub: "" }), CID, now)).toBeNull();
    expect(googleIdTokenSubject(fakeGoogleIdToken("a@x.com", { sub: "has space" }), CID, now)).toBeNull();
  });
});

describe("Google connect: one account per tenant", () => {
  it("the first tenant claims the account; a second tenant gets account_taken and nothing is saved", async () => {
    const { a, b } = await setup();
    signInAs("shared@example.com");
    expect(await connect(a)).toBe("connected");
    expect((await a.connections.load("google"))?.accountId).toBe(sha256(subOf("shared@example.com")));
    expect(JSON.parse((await a.kv.get(identKey("shared@example.com")))!)).toMatchObject({ tenantId: a.tenant.id });

    expect(await connect(b)).toBe("account_taken");
    expect(await b.connections.hasRecord("google")).toBe(false);
    expect((await a.connections.load("google"))?.account).toBe("shared@example.com");
  });

  it("the public callback redirects with connect=account_taken", async () => {
    const { a, b } = await setup();
    signInAs("shared@example.com");
    expect(await connect(a)).toBe("connected");
    const state = await issueOAuthState(b, "google", VERIFIER);
    const res = await callbackGet(req("GET", `/api/connections/google/callback?code=c&state=${state}`), P("google"));
    expect(new URL(res.headers.get("location")!).searchParams.get("connect")).toBe("account_taken");
    expect(isConnectResultCode("account_taken")).toBe(true);
    expect(CONNECT_RESULT_TEXT.account_taken.status).toBe(409);
  });

  it("the same tenant reconnecting the same account is fine", async () => {
    const { a } = await setup();
    signInAs("me@example.com");
    expect(await connect(a)).toBe("connected");
    expect(await connect(a)).toBe("connected");
  });

  it("a disconnect releases the account for another tenant", async () => {
    const { a, b } = await setup();
    signInAs("shared@example.com");
    expect(await connect(a)).toBe("connected");
    await disconnect(a, "google");
    expect(await a.kv.get(identKey("shared@example.com"))).toBeNull();
    expect(await connect(b)).toBe("connected");
  });

  it("switching to another account releases the old one", async () => {
    const { a, b } = await setup();
    signInAs("first@example.com");
    expect(await connect(a)).toBe("connected");
    signInAs("second@example.com");
    expect(await connect(a)).toBe("connected");
    expect(await a.kv.get(identKey("first@example.com"))).toBeNull();
    signInAs("first@example.com");
    expect(await connect(b)).toBe("connected");
  });

  it("keys by sub, not email: the same address under a different sub is a different account", async () => {
    const { a, b } = await setup();
    signInAs("reused@example.com", { refresh_token: "rt1", id_token: fakeGoogleIdToken("reused@example.com", { sub: "111" }) });
    expect(await connect(a)).toBe("connected");
    signInAs("reused@example.com", { refresh_token: "rt2", id_token: fakeGoogleIdToken("reused@example.com", { sub: "222" }) });
    expect(await connect(b)).toBe("connected");
  });

  it("the owner tenant claims its mailbox too, so a customer can't take it", async () => {
    const { deps, a } = await setup();
    const odeps = await ownerTenantDeps(deps);
    signInAs("owner@example.com");
    expect(await connect(odeps)).toBe("connected");
    expect(await connect(a)).toBe("account_taken");
    expect(await a.connections.hasRecord("google")).toBe(false);
  });

  it("a customer can't connect the owner's allowlisted mailbox even before the owner has claimed it", async () => {
    const { a } = await setup();
    process.env.GOOGLE_ALLOWED_EMAIL = "Owner@Example.com";
    signInAs("owner@example.com");
    expect(await connect(a)).toBe("account_taken");
    expect(await a.connections.hasRecord("google")).toBe(false);
    expect(await a.kv.get(identKey("owner@example.com"))).toBeNull();
  });

  it("no usable ID token: failed, nothing saved, nothing claimed", async () => {
    const { a } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    signInAs("me@example.com", { refresh_token: "rt", scope: "openid" });
    expect(await connect(a)).toBe("failed");
    signInAs("me@example.com", { refresh_token: "rt", id_token: fakeGoogleIdToken("me@example.com", { aud: "someone-else" }) });
    expect(await connect(a)).toBe("failed");
    expect(await a.connections.hasRecord("google")).toBe(false);
    expect(await a.kv.get(identKey("me@example.com"))).toBeNull();
  });

  it("reuses a stored refresh token only for the same Google account", async () => {
    const { a } = await setup();
    signInAs("first@example.com");
    expect(await connect(a)).toBe("connected");
    // Google returned no refresh token for a different account: the old token must not be reused.
    signInAs("second@example.com", { id_token: fakeGoogleIdToken("second@example.com") });
    expect(await connect(a)).toBe("no_refresh_token");
    expect((await a.connections.load("google"))?.account).toBe("first@example.com");
    expect(await a.kv.get(identKey("second@example.com"))).toBeNull();
    // Same account, no new refresh token: the stored one is kept.
    signInAs("first@example.com", { id_token: fakeGoogleIdToken("first@example.com") });
    expect(await connect(a)).toBe("connected");
    expect((await a.connections.load("google"))?.secret).toBe("rt-first@example.com");
  });

  it("a failed save releases a claim it just made", async () => {
    const { a, b } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    signInAs("shared@example.com");
    const broken = { ...a, googleTokens: Object.assign(Object.create(Object.getPrototypeOf(a.googleTokens)), a.googleTokens, { save: async () => { throw new Error("redis down"); } }) };
    const state = await issueOAuthState(a, "google", VERIFIER);
    expect((await googleOAuth.complete(broken, new URLSearchParams({ code: "c", state }), getDeps())).code).toBe("failed");
    expect(await a.kv.get(identKey("shared@example.com"))).toBeNull();
    expect(await connect(b)).toBe("connected");
  });

  it("the legacy owner scope (no tenant id) connects without claiming", async () => {
    const { deps } = await setup();
    signInAs("owner@example.com");
    expect(deps.tenant.id).toBeNull();
    // As when the owner record is unreadable: the flow runs on the legacy scope itself.
    const state = await issueOAuthState(deps, "google", VERIFIER);
    expect((await googleOAuth.complete(deps, new URLSearchParams({ code: "c", state }))).code).toBe("connected");
    expect(await deps.kv.get(identKey("owner@example.com"))).toBeNull();
  });

  it("the registered /api/google/callback renders the 409 page without detail", async () => {
    const { a, b } = await setup();
    signInAs("shared@example.com");
    expect(await connect(a)).toBe("connected");
    const state = await issueOAuthState(b, "google", VERIFIER);
    const res = await googleCallbackGet(req("GET", `/api/google/callback?code=c&state=${state}`));
    expect(res.status).toBe(409);
    const body = await res.text();
    expect(body).toContain("Account already connected");
    expect(body).not.toContain("shared@example.com");
  });

  it("two tenants racing for one account: exactly one connects", async () => {
    const { a, b } = await setup();
    signInAs("shared@example.com");
    const codes = await Promise.all([connect(a), connect(b)]);
    expect(codes.sort()).toEqual(["account_taken", "connected"]);
  });

  it("the owner's connection from before A3-ii (no accountId, no claim) still blocks a customer", async () => {
    const { deps, a } = await setup();
    const odeps = await ownerTenantDeps(deps);
    await odeps.googleTokens.save({ refreshToken: "rt-old", email: "Owner@Example.com", connectedAt: "2026-11-01T00:00:00.000Z" });
    signInAs("owner@example.com");
    expect(await connect(a)).toBe("account_taken");
    expect(await a.connections.hasRecord("google")).toBe(false);
    // Another mailbox is fine.
    signInAs("mine@example.com");
    expect(await connect(a)).toBe("connected");
  });

  it("the owner tenant connecting an account a customer holds gets account_taken (allowlist set)", async () => {
    const { deps, a } = await setup();
    signInAs("owner@example.com");
    expect(await connect(a)).toBe("connected");
    process.env.GOOGLE_ALLOWED_EMAIL = "owner@example.com";
    expect(await connect(await ownerTenantDeps(deps))).toBe("account_taken");
  });

  it("disconnect keeps the claim until the revoke at Google has been attempted", async () => {
    const { a } = await setup();
    signInAs("shared@example.com");
    expect(await connect(a)).toBe("connected");
    let seenDuringRevoke: string | null = "unset";
    vi.spyOn(google.auth.OAuth2.prototype, "revokeToken").mockImplementation((async () => {
      seenDuringRevoke = await a.kv.get(identKey("shared@example.com"));
      throw new Error("network down");
    }) as never);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await disconnect(a, "google");
    expect(seenDuringRevoke).not.toBeNull();
    expect(await a.kv.get(identKey("shared@example.com"))).toBeNull(); // released even though revoke failed
  });
});

describe("orphaned claims are taken over", () => {
  it("never from the owner tenant, even when its record can't be read right now", async () => {
    const { deps, a } = await setup();
    const ownerId = (await deps.tenants.ownerTenantId())!;
    await a.kv.set(identKey("owner@example.com"), JSON.stringify({ tenantId: ownerId, at: 0 }));
    await deps.kv.set(globalKey("tenant", ownerId), "{corrupt");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    signInAs("owner@example.com");
    expect(await connect(a)).toBe("account_taken");
    expect(JSON.parse((await a.kv.get(identKey("owner@example.com")))!).tenantId).toBe(ownerId);
  });

  it("not while g:owner is unreadable", async () => {
    const { deps, a, b } = await setup();
    signInAs("shared@example.com");
    expect(await connect(a)).toBe("connected");
    await a.connections.clear("google");
    await a.kv.set(identKey("shared@example.com"), JSON.stringify({ tenantId: a.tenant.id, at: 0 }));
    await deps.kv.set(globalKey("owner"), "corrupt");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const state = await issueOAuthState(b, "google", VERIFIER);
    expect((await googleOAuth.complete(b, new URLSearchParams({ code: "c", state }), deps)).code).toBe("account_taken");
  });

  it("not from a holder whose tenant record or Google record can't be read", async () => {
    const { a, b } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    signInAs("shared@example.com");
    expect(await connect(a)).toBe("connected");
    await a.kv.set(identKey("shared@example.com"), JSON.stringify({ tenantId: a.tenant.id, at: 0 }));
    // Google record present but undecryptable (e.g. a key change without _PREV).
    process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    expect(await connect(b)).toBe("account_taken");
    // Corrupt holder tenant record.
    await a.kv.set(globalKey("tenant", a.tenant.id!), "{corrupt");
    expect(await connect(b)).toBe("account_taken");
  });

  it("the holder re-claiming refreshes the age guard", async () => {
    const { a, b } = await setup();
    const index = new ConnectedAccountIndex(a.kv, "gmail", () => a.clock().getTime());
    const id = sha256(subOf("shared@example.com"));
    await a.kv.set(identKey("shared@example.com"), JSON.stringify({ tenantId: a.tenant.id, at: 0 }));
    expect(await index.claim(id, a.tenant.id!)).toEqual({ kind: "claimed", fresh: false });
    expect(JSON.parse((await a.kv.get(identKey("shared@example.com")))!).at).toBe(a.clock().getTime());
    signInAs("shared@example.com");
    expect(await connect(b)).toBe("account_taken"); // a has no connection, but the claim is young
  });

  it("without a platform base the flow never takes over and refuses (fail closed)", async () => {
    const { a, b } = await setup();
    await a.kv.set(identKey("shared@example.com"), JSON.stringify({ tenantId: T1, at: 0 }));
    signInAs("shared@example.com");
    const state = await issueOAuthState(b, "google", VERIFIER);
    expect((await googleOAuth.complete(b, new URLSearchParams({ code: "c", state }))).code).toBe("account_taken");
  });

  it("the owner tenant's claim is checked against the owner's own connection, never taken over while held", async () => {
    const { deps, a } = await setup();
    const odeps = await ownerTenantDeps(deps);
    signInAs("owner@example.com");
    expect(await connect(odeps)).toBe("connected");
    await a.kv.set(identKey("owner@example.com"), JSON.stringify({ tenantId: odeps.tenant.id, at: 0 }));
    expect(await connect(a)).toBe("account_taken");
    expect(JSON.parse((await a.kv.get(identKey("owner@example.com")))!).tenantId).toBe(odeps.tenant.id);
  });

  const ago = (d: Deps, ms: number) => d.clock().getTime() - ms;
  async function orphan(d: Deps, email: string, holder: string, at: number) {
    await d.kv.set(identKey(email), JSON.stringify({ tenantId: holder, at }));
  }

  it("a holder whose connection is gone (failed release, unreadable record) loses an old claim", async () => {
    const { a, b } = await setup();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await orphan(a, "shared@example.com", a.tenant.id!, ago(a, ORPHAN_MIN_AGE_MS + 1000));
    signInAs("shared@example.com");
    expect(await connect(b)).toBe("connected");
    expect(JSON.parse((await b.kv.get(identKey("shared@example.com")))!).tenantId).toBe(b.tenant.id);
  });

  it("a young claim is never taken over (the holder may be between claim and save)", async () => {
    const { a, b } = await setup();
    await orphan(a, "shared@example.com", a.tenant.id!, ago(a, 1000));
    signInAs("shared@example.com");
    expect(await connect(b)).toBe("account_taken");
  });

  it("a holder that still has the account keeps it, however old the claim", async () => {
    const { a, b } = await setup();
    signInAs("shared@example.com");
    expect(await connect(a)).toBe("connected");
    await orphan(a, "shared@example.com", a.tenant.id!, 0);
    expect(await connect(b)).toBe("account_taken");
    expect(JSON.parse((await b.kv.get(identKey("shared@example.com")))!).tenantId).toBe(a.tenant.id);
  });

  it("a deleted or deleting holder tenant loses its claim", async () => {
    const { deps, b } = await setup();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await orphan(deps, "gone@example.com", T1, 0); // no such tenant
    signInAs("gone@example.com");
    expect(await connect(b)).toBe("connected");
  });
});
