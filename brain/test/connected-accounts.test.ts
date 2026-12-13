import { randomBytes } from "node:crypto";
import { google } from "googleapis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDeps, type Deps } from "@/lib/deps";
import { sha256 } from "@/lib/crypto";
import { globalKey } from "@/lib/platform/keys";
import { issueOAuthState } from "@/lib/platform/connect-legs";
import { accountIdFor, ConnectedAccountIndex } from "@/lib/platform/connected-accounts";
import { customerTenantDeps, ownerTenantDeps } from "@/lib/tenancy";
import { googleIdTokenSubject, googleOAuth } from "@/lib/connectors/google/oauth";
import { CONNECT_RESULT_TEXT, isConnectResultCode } from "@/lib/connectors/oauth";
import { disconnect } from "@/lib/connectors/manage";
import { GET as callbackGet } from "@/app/api/connections/[connectorId]/callback/route";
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

async function connect(d: Deps): Promise<string> {
  const state = await issueOAuthState(d, "google", VERIFIER);
  return (await googleOAuth.complete(d, new URLSearchParams({ code: "c", state }))).code;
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
    expect(JSON.parse(raw!)).toEqual({ tenantId: T1 });
    expect(raw).not.toContain("1234567890");
    expect(await index.holder(id)).toBe(T1);
  });

  it("the holder may claim again (not fresh); another tenant is refused", async () => {
    const deps = makeDeps();
    const index = new ConnectedAccountIndex(deps.kv, "gmail");
    const id = accountIdFor("42");
    await index.claim(id, T1);
    expect(await index.claim(id, T1)).toEqual({ kind: "claimed", fresh: false });
    expect(await index.claim(id, T2)).toEqual({ kind: "taken" });
    expect(await index.holder(id)).toBe(T1);
  });

  it("release drops only the releasing tenant's own entry", async () => {
    const deps = makeDeps();
    const index = new ConnectedAccountIndex(deps.kv, "gmail");
    const id = accountIdFor("42");
    await index.claim(id, T1);
    await index.release(id, T2);
    expect(await index.holder(id)).toBe(T1);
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
    expect(JSON.parse((await a.kv.get(identKey("shared@example.com")))!)).toEqual({ tenantId: a.tenant.id });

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
    expect(await connect(broken)).toBe("failed");
    expect(await a.kv.get(identKey("shared@example.com"))).toBeNull();
    expect(await connect(b)).toBe("connected");
  });

  it("the legacy owner scope (no tenant id) connects without claiming", async () => {
    const { deps } = await setup();
    signInAs("owner@example.com");
    expect(deps.tenant.id).toBeNull();
    expect(await connect(deps)).toBe("connected");
    expect(await deps.kv.get(identKey("owner@example.com"))).toBeNull();
  });
});
