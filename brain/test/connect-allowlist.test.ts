import { randomBytes } from "node:crypto";
import { sha256 } from "@/lib/crypto";
import { google } from "googleapis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDeps, type Deps } from "@/lib/deps";
import { globalKey } from "@/lib/platform/keys";
import { issueOAuthState } from "@/lib/platform/connect-legs";
import { completeConnect, issueConnectTicket } from "@/lib/connecting";
import { customerTenantDeps, ownerTenantDeps } from "@/lib/tenancy";
import { accountAllowlist, isAllowedAccount } from "@/lib/connectors/allowed-account";
import { tenantDeps } from "@/lib/deps";
import { tenantPrefixFor } from "@/lib/platform/keys";
import { GET as googleCallbackGet } from "@/app/api/google/callback/route";
import { googleOAuth } from "@/lib/connectors/google/oauth";
import { outlookOAuth } from "@/lib/connectors/outlook/oauth";
import { MicrosoftAuth, type FetchLike, type MicrosoftAppConfig } from "@/lib/connectors/outlook/auth";
import { GET as connectGet } from "@/app/api/connections/[connectorId]/connect/route";
import { GET as callbackGet } from "@/app/api/connections/[connectorId]/callback/route";
import { fakeGoogleIdToken, makeDeps, req, type TestDeps } from "./fakes";

/**
 * Accounts A3-i (docs/WEBAPP.md §3.4): `GOOGLE_ALLOWED_EMAIL` / `MICROSOFT_ALLOWED_EMAIL` guard the
 * owner tenant only. A customer connects its own mailbox; the owner (legacy scope or owner tenant)
 * is still refused any other account. Unsure who the tenant is → the allowlist applies.
 */

const P = (connectorId: string) => ({ params: Promise.resolve({ connectorId }) });
const VERIFIER = "verifier-abcdefghijklmnopqrstuvwxyz-0123456789";
const OWNER_MAIL = "owner@example.com";

beforeEach(() => {
  process.env.GOOGLE_CLIENT_ID = "cid.apps.googleusercontent.com";
  process.env.GOOGLE_CLIENT_SECRET = "csecret";
  process.env.APP_URL = "https://brain.example.com";
  process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  process.env.GOOGLE_ALLOWED_EMAIL = OWNER_MAIL;
  process.env.MICROSOFT_ALLOWED_EMAIL = OWNER_MAIL;
});
afterEach(() => {
  for (const k of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "APP_URL", "TOKEN_ENCRYPTION_KEY", "GOOGLE_ALLOWED_EMAIL", "MICROSOFT_ALLOWED_EMAIL"]) {
    delete process.env[k];
  }
  setDeps(null);
  vi.restoreAllMocks();
});

async function customer(deps: TestDeps) {
  const record = await deps.tenants.createCustomerTenant();
  return { record, cdeps: customerTenantDeps(deps, record) };
}

function fakeGoogle(email: string) {
  vi.spyOn(google.auth.OAuth2.prototype, "getToken").mockImplementation((async () => ({
    tokens: { refresh_token: `rt-${email}`, scope: "openid", id_token: fakeGoogleIdToken(email) },
  })) as never);
  vi.spyOn(google, "gmail").mockReturnValue({ users: { getProfile: async () => ({ data: { emailAddress: email } }) } } as never);
}

const CFG: MicrosoftAppConfig = {
  clientId: "ms-cid",
  clientSecret: "ms-csecret",
  redirectUri: "https://brain.example.com/api/connections/outlook/callback",
  tenant: "common",
};
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

/** `deps` with a fake Microsoft sign-in whose Graph /me answers `mail`. */
function withOutlook(deps: Deps, mail: string): Deps {
  const fn: FetchLike = async (url) =>
    url.startsWith("https://login.microsoftonline.com/")
      ? json({ token_type: "Bearer", access_token: "at", refresh_token: "rt", expires_in: 3600, scope: "https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/User.Read" })
      : json({ id: sha256(mail.toLowerCase()).slice(0, 16), mail, userPrincipalName: mail });
  const auth = new MicrosoftAuth(CFG, deps.connections, fn);
  return { ...deps, outlookAuth: () => auth };
}

const OWNER_RULE = { kind: "owner", allowed: OWNER_MAIL };

describe("accountAllowlist", () => {
  it("applies to the legacy owner scope and the owner tenant, not to a customer", async () => {
    const deps = makeDeps();
    await deps.tenants.ensureOwnerTenant();
    expect(deps.tenant.id).toBeNull();
    expect(await accountAllowlist(deps, "GOOGLE_ALLOWED_EMAIL")).toEqual(OWNER_RULE);
    const odeps = await ownerTenantDeps(deps);
    expect(odeps.tenant.id).toBeTruthy();
    expect(await accountAllowlist(odeps, "MICROSOFT_ALLOWED_EMAIL")).toEqual(OWNER_RULE);
    const { cdeps } = await customer(deps);
    expect(await accountAllowlist(cdeps, "GOOGLE_ALLOWED_EMAIL")).toEqual({ kind: "none" });
    expect(await accountAllowlist(cdeps, "MICROSOFT_ALLOWED_EMAIL")).toEqual({ kind: "none" });
  });

  it("unset or blank means no allowlist for anyone", async () => {
    const deps = makeDeps();
    process.env.GOOGLE_ALLOWED_EMAIL = "   ";
    delete process.env.MICROSOFT_ALLOWED_EMAIL;
    expect(await accountAllowlist(deps, "GOOGLE_ALLOWED_EMAIL")).toEqual({ kind: "none" });
    expect(await accountAllowlist(deps, "MICROSOFT_ALLOWED_EMAIL")).toEqual({ kind: "none" });
  });

  it("the legacy prefix alone keeps the allowlist, whatever id the scope carries", async () => {
    const deps = makeDeps();
    await deps.tenants.ensureOwnerTenant();
    const { record } = await customer(deps);
    const odd = { ...deps, tenant: { id: record.id, prefix: deps.tenant.prefix } };
    expect(await accountAllowlist(odd, "GOOGLE_ALLOWED_EMAIL")).toEqual(OWNER_RULE);
  });

  it("an owner moved to its own t: prefix (§3.2) still gets the allowlist through ownerTenantDeps", async () => {
    const deps = makeDeps();
    const owner = await deps.tenants.ensureOwnerTenant();
    const moved = { ...owner, prefix: tenantPrefixFor(owner.id) };
    await deps.kv.set(globalKey("tenant", owner.id), JSON.stringify(moved));
    const odeps = await ownerTenantDeps(deps);
    expect(odeps.tenant).toEqual({ id: owner.id, prefix: moved.prefix });
    expect(await accountAllowlist(odeps, "GOOGLE_ALLOWED_EMAIL")).toEqual(OWNER_RULE);
  });

  it("unsure (refuse, name nobody) for a customer-shaped tenant when g:owner is unreadable or missing", async () => {
    const deps = makeDeps();
    await deps.tenants.ensureOwnerTenant();
    const { cdeps } = await customer(deps);

    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = { ...cdeps, tenants: Object.assign(Object.create(Object.getPrototypeOf(cdeps.tenants)), cdeps.tenants, { ownerTenantId: async () => { throw new Error("redis down"); } }) };
    expect(await accountAllowlist(broken, "GOOGLE_ALLOWED_EMAIL")).toEqual({ kind: "unsure" });
    expect(errors).toHaveBeenCalledTimes(1);

    await deps.kv.del(globalKey("owner"));
    expect(await accountAllowlist(cdeps, "GOOGLE_ALLOWED_EMAIL")).toEqual({ kind: "unsure" });
    expect(errors).toHaveBeenCalledTimes(2); // a missing owner record is logged too
    expect(JSON.stringify(errors.mock.calls)).not.toContain(OWNER_MAIL);

    // A customer-shaped prefix without an id can't be proven either way.
    const noId = { ...deps, ...tenantDeps(deps, { id: null, prefix: cdeps.tenant.prefix }) };
    expect(await accountAllowlist(noId, "GOOGLE_ALLOWED_EMAIL")).toEqual({ kind: "unsure" });
  });

  it("matches case-insensitively, ignores surrounding spaces, and an unknown account never matches", () => {
    expect(isAllowedAccount("Owner@Example.com ", " owner@example.com")).toBe(true);
    expect(isAllowedAccount("other@example.com", OWNER_MAIL)).toBe(false);
    expect(isAllowedAccount(undefined, OWNER_MAIL)).toBe(false);
  });
});

describe("Google connect with GOOGLE_ALLOWED_EMAIL set", () => {
  it("a customer connects their own mailbox through the public connect and callback legs", async () => {
    const deps = makeDeps();
    setDeps(deps);
    await deps.tenants.ensureOwnerTenant();
    const { cdeps } = await customer(deps);
    const ticket = await issueConnectTicket(deps, cdeps, "google");
    const go = await connectGet(req("GET", `/api/connections/google/connect?ticket=${ticket}`), P("google"));
    const state = new URL(go.headers.get("location")!).searchParams.get("state")!;

    fakeGoogle("customer@example.com");
    const cb = await callbackGet(req("GET", `/api/connections/google/callback?code=c1&state=${state}`), P("google"));
    expect(new URL(cb.headers.get("location")!).searchParams.get("connect")).toBe("connected");
    expect((await cdeps.connections.load("google"))?.account).toBe("customer@example.com");
    expect(await deps.connections.hasRecord("google")).toBe(false);
  });

  it("the owner is still refused any other mailbox and nothing is saved (owner tenant and legacy state)", async () => {
    const deps = makeDeps();
    setDeps(deps);
    await deps.tenants.ensureOwnerTenant();
    const odeps = await ownerTenantDeps(deps);
    fakeGoogle("someone-else@example.com");

    const state = await issueOAuthState(odeps, "google", VERIFIER);
    expect((await completeConnect(deps, "google", new URLSearchParams({ code: "c", state }))).code).toBe("wrong_account");
    const legacy = await deps.connections.issueState("google", VERIFIER);
    expect((await googleOAuth.complete(deps, new URLSearchParams({ code: "c", state: legacy }))).code).toBe("wrong_account");
    expect(await deps.connections.hasRecord("google")).toBe(false);
  });

  it("the owner's own mailbox still connects, in any letter case", async () => {
    const deps = makeDeps();
    setDeps(deps);
    await deps.tenants.ensureOwnerTenant();
    fakeGoogle("Owner@Example.com");
    const state = await issueOAuthState(await ownerTenantDeps(deps), "google", VERIFIER);
    expect((await completeConnect(deps, "google", new URLSearchParams({ code: "c", state }))).code).toBe("connected");
  });

  it("unsure: a customer is refused as failed, Google is never called, and the owner's address never shows", async () => {
    const deps = makeDeps();
    setDeps(deps);
    await deps.tenants.ensureOwnerTenant();
    const { cdeps } = await customer(deps);
    // A missing g:owner is re-created on the callback leg (depsForTenant); a corrupt one isn't.
    await deps.kv.set(globalKey("owner"), "corrupt");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const getToken = vi.spyOn(google.auth.OAuth2.prototype, "getToken");
    const state = await issueOAuthState(cdeps, "google", VERIFIER);
    // Through /api/google/callback, the page that renders a result's detail.
    const res = await googleCallbackGet(req("GET", `/api/google/callback?code=c&state=${state}`));
    const body = await res.text();
    expect(res.status).toBe(500);
    expect(body).not.toContain(OWNER_MAIL);
    expect(getToken).not.toHaveBeenCalled();
    expect(await cdeps.connections.hasRecord("google")).toBe(false);
  });

  it("the owner's wrong_account page does name the allowed address (owner only)", async () => {
    const deps = makeDeps();
    setDeps(deps);
    await deps.tenants.ensureOwnerTenant();
    fakeGoogle("someone-else@example.com");
    const state = await issueOAuthState(await ownerTenantDeps(deps), "google", VERIFIER);
    const res = await googleCallbackGet(req("GET", `/api/google/callback?code=c&state=${state}`));
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(OWNER_MAIL);
  });
});

describe("Outlook connect with MICROSOFT_ALLOWED_EMAIL set", () => {
  it("a customer connects their own mailbox; the owner is refused another one", async () => {
    const deps = makeDeps();
    await deps.tenants.ensureOwnerTenant();
    const { cdeps } = await customer(deps);

    const c = withOutlook(cdeps, "customer@contoso.com");
    let state = await c.connections.issueState("outlook", VERIFIER);
    // `deps` = the platform base the callback leg passes (A3-iii looks up the owner's connection).
    expect(await outlookOAuth.complete(c, new URLSearchParams({ code: "c", state }), deps)).toEqual({ code: "connected", account: "customer@contoso.com" });
    expect((await cdeps.connections.load("outlook"))?.account).toBe("customer@contoso.com");

    const o = withOutlook(await ownerTenantDeps(deps), "customer@contoso.com");
    state = await o.connections.issueState("outlook", VERIFIER);
    expect((await outlookOAuth.complete(o, new URLSearchParams({ code: "c", state }))).code).toBe("wrong_account");
    expect(await deps.connections.hasRecord("outlook")).toBe(false);

    const ok = withOutlook(deps, "OWNER@example.com");
    state = await ok.connections.issueState("outlook", VERIFIER);
    expect((await outlookOAuth.complete(ok, new URLSearchParams({ code: "c", state }))).code).toBe("connected");
  });

  it("unsure: a customer gets failed with no detail and nothing is saved", async () => {
    const deps = makeDeps();
    await deps.tenants.ensureOwnerTenant();
    const { cdeps } = await customer(deps);
    await deps.kv.del(globalKey("owner"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const c = withOutlook(cdeps, "customer@contoso.com");
    const state = await c.connections.issueState("outlook", VERIFIER);
    expect(await outlookOAuth.complete(c, new URLSearchParams({ code: "c", state }))).toEqual({ code: "failed" });
    expect(await cdeps.connections.hasRecord("outlook")).toBe(false);
  });
});
