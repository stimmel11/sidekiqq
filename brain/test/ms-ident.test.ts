import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDeps, setDeps, type Deps } from "@/lib/deps";
import { completeConnect } from "@/lib/connecting";
import { sha256 } from "@/lib/crypto";
import { globalKey } from "@/lib/platform/keys";
import { issueOAuthState } from "@/lib/platform/connect-legs";
import { accountProviderFor, ORPHAN_MIN_AGE_MS } from "@/lib/platform/connected-accounts";
import { customerTenantDeps, ownerTenantDeps } from "@/lib/tenancy";
import { disconnect } from "@/lib/connectors/manage";
import { outlookOAuth } from "@/lib/connectors/outlook/oauth";
import { MicrosoftAuth, type FetchLike, type MicrosoftAppConfig } from "@/lib/connectors/outlook/auth";
import type { ConnectionStore } from "@/lib/connectors/store";
import { normalizeGraphUserId } from "@/lib/microsoft/mail";
import { GET as callbackGet } from "@/app/api/connections/[connectorId]/callback/route";
import { makeDeps, req } from "./fakes";

/**
 * Accounts A3-iii (docs/WEBAPP.md §3.4): one Microsoft account may be connected to one tenant only,
 * keyed by its Graph user id (`g:ident:microsoft:<sha256(id)>`), with the same rules as Google's
 * A3-ii (owner protection, orphan takeover, release on disconnect/switch).
 */

const VERIFIER = "ms-verifier-abcdefghijklmnopqrstuvwxyz-0123456";
const CFG: MicrosoftAppConfig = {
  clientId: "ms-cid",
  clientSecret: "ms-csecret",
  redirectUri: "https://brain.example.com/api/connections/outlook/callback",
  tenant: "common",
};
const TOKEN_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
const ME_PREFIX = "https://graph.microsoft.com/v1.0/me?";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Who the fake Microsoft signs in as for the next callbacks. */
let who: { id: string | null; mail: string } = { id: null, mail: "" };
const fakeFetch: FetchLike = async (url) => {
  if (url === TOKEN_URL) {
    return json(200, { token_type: "Bearer", access_token: "ms-at", expires_in: 3600, refresh_token: `ms-rt-${who.mail}`, scope: "https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/User.Read" });
  }
  if (url.startsWith(ME_PREFIX)) return json(200, { ...(who.id ? { id: who.id } : {}), mail: who.mail, userPrincipalName: who.mail });
  return json(404, {});
};

/** A GUID per address, so tests read naturally. */
const idOf = (mail: string) => {
  const h = sha256(mail.toLowerCase());
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};
function signInAs(mail: string, id: string | null = idOf(mail)) {
  who = { id, mail };
}
const identKey = (mail: string, id = idOf(mail)) => globalKey("ident", "microsoft", sha256(id.toLowerCase()));

beforeEach(() => {
  process.env.MICROSOFT_CLIENT_ID = CFG.clientId;
  process.env.MICROSOFT_CLIENT_SECRET = CFG.clientSecret;
  process.env.APP_URL = "https://brain.example.com";
  process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  // Customer tenants build their own MicrosoftAuth (lib/deps.ts tenantDeps) with the global fetch.
  vi.stubGlobal("fetch", fakeFetch);
});
afterEach(() => {
  for (const k of ["MICROSOFT_CLIENT_ID", "MICROSOFT_CLIENT_SECRET", "APP_URL", "TOKEN_ENCRYPTION_KEY", "MICROSOFT_ALLOWED_EMAIL"]) delete process.env[k];
  setDeps(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function setup() {
  const deps = makeDeps({ outlookAuth: (c: ConnectionStore) => new MicrosoftAuth(CFG, c, fakeFetch) });
  setDeps(deps);
  await deps.tenants.ensureOwnerTenant();
  const a = customerTenantDeps(deps, await deps.tenants.createCustomerTenant());
  const b = customerTenantDeps(deps, await deps.tenants.createCustomerTenant());
  return { deps, a, b };
}

/** Through the real callback leg (`completeConnect`), which hands the flow the platform base. */
async function connect(d: Deps): Promise<string> {
  const state = await issueOAuthState(d, "outlook", VERIFIER);
  return (await completeConnect(getDeps(), "outlook", new URLSearchParams({ code: "c", state }))).code;
}

const T1 = `t_${"a".repeat(26)}`;

describe("normalizeGraphUserId", () => {
  it("canonicalizes GUIDs and personal ids, refuses anything else", () => {
    expect(normalizeGraphUserId("0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0")).toBe("0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0");
    expect(normalizeGraphUserId("ABCDEF0123456789")).toBe("abcdef0123456789");
    expect(normalizeGraphUserId("bcdef0123456789")).toBe("0bcdef0123456789"); // leading zero dropped by Graph
    for (const bad of [undefined, null, 42, "", "x".repeat(16), "0123456789abcdef0", "../x", "0f1e2d3c4b5a69788796a5b4c3d2e1f0"]) {
      expect(normalizeGraphUserId(bad)).toBeUndefined();
    }
  });
});

describe("Microsoft connect: one account per tenant (A3-iii)", () => {
  it("maps connectors to their index; others don't claim", () => {
    expect(accountProviderFor("google")).toBe("gmail");
    expect(accountProviderFor("outlook")).toBe("microsoft");
    expect(accountProviderFor("zoom")).toBeNull();
    expect(accountProviderFor("toString")).toBeNull();
  });

  it("the first tenant claims the account; a second tenant gets account_taken and nothing is saved", async () => {
    const { a, b } = await setup();
    signInAs("shared@contoso.com");
    expect(await connect(a)).toBe("connected");
    const stored = await a.connections.load("outlook");
    expect(stored?.accountId).toBe(sha256(idOf("shared@contoso.com")));
    expect(JSON.parse((await a.kv.get(identKey("shared@contoso.com")))!)).toMatchObject({ tenantId: a.tenant.id });
    // Only the hash is stored anywhere.
    expect(JSON.stringify(await a.kv.get(identKey("shared@contoso.com")))).not.toContain(idOf("shared@contoso.com"));

    expect(await connect(b)).toBe("account_taken");
    expect(await b.connections.hasRecord("outlook")).toBe(false);
    expect((await a.connections.load("outlook"))?.account).toBe("shared@contoso.com");
  });

  it("the public callback redirects with connect=account_taken and no detail", async () => {
    const { a, b } = await setup();
    signInAs("shared@contoso.com");
    expect(await connect(a)).toBe("connected");
    const state = await issueOAuthState(b, "outlook", VERIFIER);
    const res = await callbackGet(req("GET", `/api/connections/outlook/callback?code=c&state=${state}`), { params: Promise.resolve({ connectorId: "outlook" }) });
    expect(res.status).toBe(303);
    const to = new URL(res.headers.get("location")!);
    expect(to.searchParams.get("connect")).toBe("account_taken");
    expect(to.toString()).not.toContain("shared");
  });

  it("the id is compared case-insensitively (GUIDs)", async () => {
    const { a, b } = await setup();
    signInAs("shared@contoso.com", idOf("shared@contoso.com"));
    expect(await connect(a)).toBe("connected");
    signInAs("shared@contoso.com", idOf("shared@contoso.com").toUpperCase());
    expect(await connect(b)).toBe("account_taken");
  });

  it("keys by Graph id, not email: the same address under a different id is a different account", async () => {
    const { a, b } = await setup();
    signInAs("reused@contoso.com", "0123456789abcdef");
    expect(await connect(a)).toBe("connected");
    signInAs("reused@contoso.com", "fedcba9876543210");
    expect(await connect(b)).toBe("connected");
  });

  it("Google and Microsoft claims live in separate indexes", async () => {
    const { a, b } = await setup();
    signInAs("shared@contoso.com");
    expect(await connect(a)).toBe("connected");
    // The same hashed id in the gmail index is unrelated.
    await b.kv.set(globalKey("ident", "gmail", sha256(idOf("shared@contoso.com"))), JSON.stringify({ tenantId: b.tenant.id, at: 0 }));
    expect(JSON.parse((await a.kv.get(identKey("shared@contoso.com")))!).tenantId).toBe(a.tenant.id);
  });

  it("a disconnect releases the account for another tenant", async () => {
    const { a, b } = await setup();
    signInAs("shared@contoso.com");
    expect(await connect(a)).toBe("connected");
    expect(await disconnect(a, "outlook")).toEqual({ ok: true, revoked: false });
    expect(await a.kv.get(identKey("shared@contoso.com"))).toBeNull();
    expect(await connect(b)).toBe("connected");
  });

  it("a disconnect of a connection that needs reauth releases too", async () => {
    const { a, b } = await setup();
    signInAs("shared@contoso.com");
    expect(await connect(a)).toBe("connected");
    await a.connections.updateIfUnchanged("outlook", (v) => ({ ...v, status: "needs_reauth" }));
    await disconnect(a, "outlook");
    expect(await a.kv.get(identKey("shared@contoso.com"))).toBeNull();
    expect(await connect(b)).toBe("connected");
  });

  it("switching to another account releases the old one", async () => {
    const { a, b } = await setup();
    signInAs("first@contoso.com");
    expect(await connect(a)).toBe("connected");
    signInAs("second@contoso.com");
    expect(await connect(a)).toBe("connected");
    expect(await a.kv.get(identKey("first@contoso.com"))).toBeNull();
    signInAs("first@contoso.com");
    expect(await connect(b)).toBe("connected");
  });

  it("the same tenant reconnecting the same account is fine", async () => {
    const { a } = await setup();
    signInAs("me@contoso.com");
    expect(await connect(a)).toBe("connected");
    expect(await connect(a)).toBe("connected");
    expect(JSON.parse((await a.kv.get(identKey("me@contoso.com")))!).tenantId).toBe(a.tenant.id);
  });

  it("no usable Graph id: failed, nothing saved, nothing claimed", async () => {
    const { a } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    signInAs("me@contoso.com", null);
    expect(await connect(a)).toBe("failed");
    signInAs("me@contoso.com", "x".repeat(16));
    expect(await connect(a)).toBe("failed");
    expect(await a.connections.hasRecord("outlook")).toBe(false);
  });

  it("the owner tenant claims its mailbox too, so a customer can't take it", async () => {
    const { deps, a } = await setup();
    const odeps = await ownerTenantDeps(deps);
    signInAs("owner@contoso.com");
    expect(await connect(odeps)).toBe("connected");
    expect(JSON.parse((await a.kv.get(identKey("owner@contoso.com")))!).tenantId).toBe(odeps.tenant.id);
    expect(await connect(a)).toBe("account_taken");
    expect(await a.connections.hasRecord("outlook")).toBe(false);
  });

  it("a customer can't connect the owner's allowlisted mailbox even before the owner has claimed it", async () => {
    const { a } = await setup();
    process.env.MICROSOFT_ALLOWED_EMAIL = "Owner@Contoso.com";
    signInAs("owner@contoso.com");
    expect(await connect(a)).toBe("account_taken");
    expect(await a.connections.hasRecord("outlook")).toBe(false);
    expect(await a.kv.get(identKey("owner@contoso.com"))).toBeNull();
  });

  it("the owner's connection from before A3-iii (no accountId, no claim) still blocks a customer", async () => {
    const { deps, a } = await setup();
    const odeps = await ownerTenantDeps(deps);
    await odeps.connections.save("outlook", {
      secret: "ms-rt-old",
      secretKind: "refresh_token",
      account: "Owner@Contoso.com",
      grantedScopes: ["offline_access", "User.Read", "Mail.Read"],
      connectedAt: "2026-11-01T00:00:00.000Z",
    });
    signInAs("owner@contoso.com");
    expect(await connect(a)).toBe("account_taken");
    signInAs("mine@contoso.com");
    expect(await connect(a)).toBe("connected");
  });

  it("a personal id with or without its leading zero is the same account", async () => {
    const { a, b } = await setup();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    signInAs("me@outlook.com", "0abcdef012345678");
    expect(await connect(a)).toBe("connected");
    signInAs("me@outlook.com", "ABCDEF012345678");
    expect(await connect(b)).toBe("account_taken");
  });

  it("the owner's old unlabelled Outlook connection (no accountId, no address) refuses customers until the owner reconnects", async () => {
    const { deps, a } = await setup();
    const odeps = await ownerTenantDeps(deps);
    await odeps.connections.save("outlook", {
      secret: "ms-rt-old",
      secretKind: "refresh_token",
      grantedScopes: ["offline_access", "User.Read", "Mail.Read"],
      connectedAt: "2026-11-01T00:00:00.000Z",
    });
    signInAs("anyone@contoso.com");
    expect(await connect(a)).toBe("account_taken");
    signInAs("owner@contoso.com");
    expect(await connect(odeps)).toBe("connected");
    signInAs("anyone@contoso.com");
    expect(await connect(a)).toBe("connected");
  });

  it("an unreadable owner Outlook connection fails the customer's connect (nothing saved or claimed)", async () => {
    const { deps, a } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const odeps = await ownerTenantDeps(deps);
    const proto = Object.getPrototypeOf(odeps.connections) as ConnectionStore;
    const realLoad = proto.load;
    vi.spyOn(proto, "load").mockImplementation(async function (this: ConnectionStore, id: string) {
      if (this === odeps.connections) throw new Error("decrypt failed");
      return realLoad.call(this, id);
    });
    signInAs("mine@contoso.com");
    expect(await connect(a)).not.toBe("connected");
    expect(await a.kv.get(identKey("mine@contoso.com"))).toBeNull();
  });

  it("the legacy owner scope (no tenant id) connects without claiming", async () => {
    const { deps } = await setup();
    signInAs("owner@contoso.com");
    expect(deps.tenant.id).toBeNull();
    const state = await issueOAuthState(deps, "outlook", VERIFIER);
    expect((await outlookOAuth.complete(deps, new URLSearchParams({ code: "c", state }))).code).toBe("connected");
    expect((await deps.connections.load("outlook"))?.accountId).toBe(sha256(idOf("owner@contoso.com")));
    expect(await deps.kv.get(identKey("owner@contoso.com"))).toBeNull();
  });

  it("a failed save releases a claim it just made", async () => {
    const { a, b } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    signInAs("shared@contoso.com");
    // The callback builds the tenant's deps (and its MicrosoftAuth) itself.
    vi.spyOn(MicrosoftAuth.prototype, "saveConnection").mockRejectedValueOnce(new Error("redis down"));
    expect(await connect(a)).toBe("failed");
    expect(await a.kv.get(identKey("shared@contoso.com"))).toBeNull();
    expect(await connect(b)).toBe("connected");
  });

  it("two tenants racing for one account: exactly one connects", async () => {
    const { a, b } = await setup();
    signInAs("shared@contoso.com");
    const codes = await Promise.all([connect(a), connect(b)]);
    expect(codes.sort()).toEqual(["account_taken", "connected"]);
  });
});

describe("orphaned Microsoft claims are taken over", () => {
  const ago = (d: Deps, ms: number) => d.clock().getTime() - ms;

  it("a holder whose Outlook connection is gone loses an old claim", async () => {
    const { a, b } = await setup();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await a.kv.set(identKey("shared@contoso.com"), JSON.stringify({ tenantId: a.tenant.id, at: ago(a, ORPHAN_MIN_AGE_MS + 1000) }));
    signInAs("shared@contoso.com");
    expect(await connect(b)).toBe("connected");
    expect(JSON.parse((await b.kv.get(identKey("shared@contoso.com")))!).tenantId).toBe(b.tenant.id);
  });

  it("a young claim is never taken over", async () => {
    const { a, b } = await setup();
    await a.kv.set(identKey("shared@contoso.com"), JSON.stringify({ tenantId: a.tenant.id, at: ago(a, 1000) }));
    signInAs("shared@contoso.com");
    expect(await connect(b)).toBe("account_taken");
  });

  it("a holder that still has the account keeps it, however old the claim", async () => {
    const { a, b } = await setup();
    signInAs("shared@contoso.com");
    expect(await connect(a)).toBe("connected");
    await a.kv.set(identKey("shared@contoso.com"), JSON.stringify({ tenantId: a.tenant.id, at: 0 }));
    expect(await connect(b)).toBe("account_taken");
  });

  it("a holder's Google connection doesn't count as holding the Microsoft account", async () => {
    const { a, b } = await setup();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    signInAs("shared@contoso.com");
    expect(await connect(a)).toBe("connected");
    // Move a's credential to the wrong connector id: its Outlook record is gone.
    const stored = (await a.connections.load("outlook"))!;
    await a.connections.save("google", { ...stored });
    await a.connections.clear("outlook");
    await a.kv.set(identKey("shared@contoso.com"), JSON.stringify({ tenantId: a.tenant.id, at: 0 }));
    expect(await connect(b)).toBe("connected");
  });

  it("a missing holder tenant loses its claim; the owner never does", async () => {
    const { deps, a, b } = await setup();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await deps.kv.set(identKey("gone@contoso.com"), JSON.stringify({ tenantId: T1, at: 0 }));
    signInAs("gone@contoso.com");
    expect(await connect(b)).toBe("connected");

    const ownerId = (await deps.tenants.ownerTenantId())!;
    await deps.kv.set(identKey("owner@contoso.com"), JSON.stringify({ tenantId: ownerId, at: 0 }));
    signInAs("owner@contoso.com");
    expect(await connect(a)).toBe("account_taken");
  });

  it("without a platform base the flow never takes over and refuses (fail closed)", async () => {
    const { a, b } = await setup();
    await a.kv.set(identKey("shared@contoso.com"), JSON.stringify({ tenantId: a.tenant.id, at: 0 }));
    signInAs("shared@contoso.com");
    const state = await issueOAuthState(b, "outlook", VERIFIER);
    expect((await outlookOAuth.complete(b, new URLSearchParams({ code: "c", state }))).code).toBe("account_taken");
  });
});
