import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { google } from "googleapis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDeps } from "@/lib/deps";
import { pkceChallenge, sha256 } from "@/lib/crypto";
import { globalKey } from "@/lib/platform/keys";
import { ConnectLegIndex, issueOAuthState } from "@/lib/platform/connect-legs";
import { completeConnect, issueConnectTicket, redeemConnectTicket } from "@/lib/connecting";
import { customerTenantDeps, ownerTenantDeps } from "@/lib/tenancy";
import { startConnect } from "@/lib/connectors/manage";
import { GET as connectGet, POST as connectPost } from "@/app/api/connections/[connectorId]/connect/route";
import { GET as callbackGet } from "@/app/api/connections/[connectorId]/callback/route";
import { GET as googleCallbackGet } from "@/app/api/google/callback/route";
import { middleware } from "@/middleware";
import { NextRequest } from "next/server";
import { fakeGoogleIdToken, makeDeps, req, type TestDeps } from "./fakes";

/**
 * Accounts slice A2-iii (docs/WEBAPP.md §3.1, §3.4): connect tickets and OAuth states have global
 * `g:ticket` / `g:oauth` entries naming the tenant and connector, so the unauthenticated browser
 * legs connect the tenant that started them. Legacy owner tickets/states still work; nothing else
 * ever lands in the owner tenant. The `/api/google/connect` alias is gone.
 */

const OWNER = { "x-owner-secret": "test-owner-secret-0123456789" };
const P = (connectorId: string) => ({ params: Promise.resolve({ connectorId }) });
const ticketKey = (t: string) => globalKey("ticket", sha256(t));
const oauthKey = (s: string) => globalKey("oauth", sha256(s));
const VERIFIER = "verifier-abcdefghijklmnopqrstuvwxyz-0123456789";

beforeEach(() => {
  process.env.GOOGLE_CLIENT_ID = "cid.apps.googleusercontent.com";
  process.env.GOOGLE_CLIENT_SECRET = "csecret";
  process.env.APP_URL = "https://brain.example.com";
  process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
});
afterEach(() => {
  delete process.env.GOOGLE_CLIENT_ID;
  delete process.env.GOOGLE_CLIENT_SECRET;
  delete process.env.APP_URL;
  delete process.env.TOKEN_ENCRYPTION_KEY;
  vi.restoreAllMocks();
});

async function customer(deps: TestDeps) {
  const record = await deps.tenants.createCustomerTenant();
  return { record, cdeps: customerTenantDeps(deps, record) };
}

/** Google's token exchange and profile read, faked: returns a refresh token for `email`. */
function fakeGoogle(email: string) {
  const getToken = vi.spyOn(google.auth.OAuth2.prototype, "getToken").mockImplementation((async () => ({
    tokens: { refresh_token: `rt-${email}`, scope: "openid", id_token: fakeGoogleIdToken(email) },
  })) as never);
  vi.spyOn(google, "gmail").mockReturnValue({ users: { getProfile: async () => ({ data: { emailAddress: email } }) } } as never);
  return getToken;
}

async function ownerLink(): Promise<string> {
  const res = await connectPost(req("POST", "/api/connections/google/connect", { headers: OWNER }), P("google"));
  expect(res.status).toBe(200);
  const url = new URL(((await res.json()) as { url: string }).url);
  return url.pathname + url.search;
}

describe("ConnectLegIndex", () => {
  it("stores only the nonce's hash with tenant + connector and a TTL, and consumes once", async () => {
    const deps = makeDeps();
    const tenantId = (await deps.tenants.createCustomerTenant()).id;
    const index = new ConnectLegIndex(deps.kv);
    const nonce = "abcdefghijklmnopqrstuvwxyz012345";
    await index.put("ticket", nonce, { tenantId, connectorId: "zoom" }, 300);
    expect(JSON.parse((await deps.kv.get(ticketKey(nonce)))!)).toEqual({ tenantId, connectorId: "zoom" });
    expect(deps.kv.keys().some((k) => k.includes(nonce))).toBe(false);
    // Kinds don't mix.
    expect(await index.consume("oauth", nonce)).toEqual({ kind: "absent" });
    expect(await index.consume("ticket", nonce)).toEqual({ kind: "found", entry: { tenantId, connectorId: "zoom" } });
    expect(await index.consume("ticket", nonce)).toEqual({ kind: "absent" });

    await index.put("oauth", nonce, { tenantId, connectorId: "google" }, 600);
    deps.setNow(new Date(deps.clock().getTime() + 601_000));
    expect(await index.consume("oauth", nonce)).toEqual({ kind: "absent" });
  });

  it("refuses bad tenant ids, connector ids and nonces at put; never reuses a nonce", async () => {
    const deps = makeDeps();
    const tenantId = (await deps.tenants.createCustomerTenant()).id;
    const index = new ConnectLegIndex(deps.kv);
    await expect(index.put("ticket", "abcdefghijklmnop", { tenantId: "t_bad", connectorId: "zoom" }, 60)).rejects.toThrow();
    await expect(index.put("ticket", "abcdefghijklmnop", { tenantId, connectorId: "Bad:Id" }, 60)).rejects.toThrow();
    await expect(index.put("ticket", "short", { tenantId, connectorId: "zoom" }, 60)).rejects.toThrow();
    await index.put("ticket", "abcdefghijklmnop", { tenantId, connectorId: "zoom" }, 60);
    await expect(index.put("ticket", "abcdefghijklmnop", { tenantId, connectorId: "zoom" }, 60)).rejects.toThrow(/in use/);
    expect(await index.consume("ticket", "has spaces and : colons")).toEqual({ kind: "absent" });
  });

  it("an unreadable entry is logged, destroyed, and reported as unreadable (never absent)", async () => {
    const deps = makeDeps();
    const index = new ConnectLegIndex(deps.kv);
    await deps.kv.set(oauthKey("abcdefghijklmnop"), "{not json");
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await index.consume("oauth", "abcdefghijklmnop")).toEqual({ kind: "unreadable" });
    expect(err).toHaveBeenCalled();
    expect(await deps.kv.get(oauthKey("abcdefghijklmnop"))).toBeNull();
  });
});

describe("owner connect", () => {
  it("POST mints a global ticket for the owner tenant; GET opens Google with a state that names the owner", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const path = await ownerLink();
    const ticket = new URL(path, "https://x").searchParams.get("ticket")!;
    const ownerId = await deps.tenants.ownerTenantId();
    expect(ownerId).toMatch(/^t_/);
    expect(JSON.parse((await deps.kv.get(ticketKey(ticket)))!)).toEqual({ tenantId: ownerId, connectorId: "google" });
    expect(await deps.kv.get(`t:conn:google:ticket:${ticket}`)).toBeNull(); // nothing legacy

    const go = await connectGet(req("GET", path), P("google"));
    expect(go.status).toBe(307);
    const loc = new URL(go.headers.get("location")!);
    const state = loc.searchParams.get("state")!;
    expect(JSON.parse((await deps.kv.get(oauthKey(state)))!)).toEqual({ tenantId: ownerId, connectorId: "google" });
    expect(deps.kv.keys().some((k) => k.startsWith(globalKey("oauth")) && k.includes(state))).toBe(false);
    // The PKCE verifier stays under the owner's prefix.
    const verifier = await deps.connections.consumeState("google", state);
    expect(pkceChallenge(verifier!)).toBe(loc.searchParams.get("code_challenge"));
    expect((await connectGet(req("GET", path), P("google"))).status).toBe(401); // single use
  });

  it("the full round trip stores the credential in the owner tenant and burns both state records", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const getToken = fakeGoogle("owner@example.com");
    const go = await connectGet(req("GET", await ownerLink()), P("google"));
    const state = new URL(go.headers.get("location")!).searchParams.get("state")!;

    const cb = await callbackGet(req("GET", `/api/connections/google/callback?code=c1&state=${state}`), P("google"));
    expect(new URL(cb.headers.get("location")!).searchParams.get("connect")).toBe("connected");
    expect(getToken).toHaveBeenCalledTimes(1);
    expect((await deps.connections.load("google"))?.account).toBe("owner@example.com");
    expect(await deps.kv.get(oauthKey(state))).toBeNull();

    // Replay: no global entry and no tenant state left.
    const again = await callbackGet(req("GET", `/api/connections/google/callback?code=c1&state=${state}`), P("google"));
    expect(new URL(again.headers.get("location")!).searchParams.get("connect")).toBe("expired");
    expect(getToken).toHaveBeenCalledTimes(1);
  });

  it("the registered /api/google/callback resolves the tenant the same way", async () => {
    const deps = makeDeps();
    setDeps(deps);
    fakeGoogle("owner@example.com");
    const go = await connectGet(req("GET", await ownerLink()), P("google"));
    const state = new URL(go.headers.get("location")!).searchParams.get("state")!;
    const res = await googleCallbackGet(req("GET", `/api/google/callback?code=c1&state=${state}`));
    expect(res.status).toBe(200);
    expect((await deps.connections.load("google"))?.account).toBe("owner@example.com");
  });

  it("the dashboard action path (startConnect with owner tenant deps) writes the global state entry", async () => {
    const deps = makeDeps();
    const owner = await ownerTenantDeps(deps);
    const url = new URL(await startConnect(owner, "google"));
    const state = url.searchParams.get("state")!;
    expect(JSON.parse((await deps.kv.get(oauthKey(state)))!)).toMatchObject({ tenantId: owner.tenant.id, connectorId: "google" });
  });

  it("legacy tickets and states minted before A2-iii still work, for the owner only", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const ticket = await deps.connections.issueConnectTicket("google", 300);
    const go = await connectGet(req("GET", `/api/connections/google/connect?ticket=${ticket}`), P("google"));
    expect(go.status).toBe(307);

    fakeGoogle("owner@example.com");
    const state = await deps.connections.issueState("google", VERIFIER); // no global entry
    const cb = await callbackGet(req("GET", `/api/connections/google/callback?code=c1&state=${state}`), P("google"));
    expect(new URL(cb.headers.get("location")!).searchParams.get("connect")).toBe("connected");
    expect((await deps.connections.load("google"))?.account).toBe("owner@example.com");
  });

  it("falls back to a legacy ticket and state when the owner tenant record is unreadable", async () => {
    const deps = makeDeps();
    setDeps(deps);
    await deps.kv.set(globalKey("owner"), "garbage");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const path = await ownerLink();
    const ticket = new URL(path, "https://x").searchParams.get("ticket")!;
    expect(await deps.kv.get(ticketKey(ticket))).toBeNull();
    const go = await connectGet(req("GET", path), P("google"));
    expect(go.status).toBe(307);
    const state = new URL(go.headers.get("location")!).searchParams.get("state")!;
    expect(await deps.kv.get(oauthKey(state))).toBeNull();
    fakeGoogle("owner@example.com");
    const cb = await callbackGet(req("GET", `/api/connections/google/callback?code=c1&state=${state}`), P("google"));
    expect(new URL(cb.headers.get("location")!).searchParams.get("connect")).toBe("connected");
  });
});

describe("customer connect", () => {
  it("a customer's ticket and state connect that customer only, never the owner", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { record, cdeps } = await customer(deps);
    const ticket = await issueConnectTicket(deps, cdeps, "google");
    expect(JSON.parse((await deps.kv.get(ticketKey(ticket)))!)).toEqual({ tenantId: record.id, connectorId: "google" });

    const go = await connectGet(req("GET", `/api/connections/google/connect?ticket=${ticket}`), P("google"));
    expect(go.status).toBe(307);
    const state = new URL(go.headers.get("location")!).searchParams.get("state")!;
    expect(JSON.parse((await deps.kv.get(oauthKey(state)))!)).toEqual({ tenantId: record.id, connectorId: "google" });
    // Verifier lives under the customer's prefix, not the owner's.
    expect(deps.kv.keys().some((k) => k.startsWith(`${record.prefix}:conn:google:state:`))).toBe(true);

    fakeGoogle("customer@example.com");
    const cb = await callbackGet(req("GET", `/api/connections/google/callback?code=c1&state=${state}`), P("google"));
    expect(new URL(cb.headers.get("location")!).searchParams.get("connect")).toBe("connected");
    expect((await cdeps.connections.load("google"))?.account).toBe("customer@example.com");
    expect(await deps.connections.hasRecord("google")).toBe(false);
  });

  it("a ticket or state for another connector is refused and used up, with no owner fallback", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { record, cdeps } = await customer(deps);
    const ticket = await issueConnectTicket(deps, cdeps, "zoom");
    expect(await redeemConnectTicket(deps, "google", ticket)).toBeNull();
    expect(await deps.kv.get(ticketKey(ticket))).toBeNull();
    expect(await redeemConnectTicket(deps, "zoom", ticket)).toBeNull();

    // A zoom state replayed on the google callback, then on the zoom callback.
    const state = await issueOAuthState(cdeps, "zoom", VERIFIER);
    const getToken = fakeGoogle("x@example.com");
    expect(await completeConnect(deps, "google", new URLSearchParams({ code: "c", state }))).toEqual({ code: "invalid" });
    expect(getToken).not.toHaveBeenCalled();
    expect(deps.kv.keys().some((k) => k.startsWith(`${record.prefix}:conn:zoom:state:`))).toBe(false); // burned
    expect((await completeConnect(deps, "zoom", new URLSearchParams({ code: "c", state }))).code).toBe("expired");
  });

  it("a tenant that is being deleted, or a forged entry for an unknown tenant, connects nothing", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { record, cdeps } = await customer(deps);
    const ticket = await issueConnectTicket(deps, cdeps, "google");
    const state = await issueOAuthState(cdeps, "google", VERIFIER);
    await deps.kv.set(globalKey("tenant", record.id), JSON.stringify({ ...record, status: "deleting" }));
    expect((await connectGet(req("GET", `/api/connections/google/connect?ticket=${ticket}`), P("google"))).status).toBe(401);
    const getToken = fakeGoogle("x@example.com");
    expect((await completeConnect(deps, "google", new URLSearchParams({ code: "c", state }))).code).toBe("expired");

    const forged = "forgedstate-abcdefghijklmnop";
    await deps.kv.set(oauthKey(forged), JSON.stringify({ tenantId: "t_aaaaaaaaaaaaaaaaaaaaaaaaaa", connectorId: "google" }));
    // Even with an owner legacy state of the same value, a global entry never falls back to the owner.
    await deps.kv.set(`t:conn:google:state:${forged}`, VERIFIER, { exSeconds: 600 });
    expect((await completeConnect(deps, "google", new URLSearchParams({ code: "c", state: forged }))).code).toBe("expired");
    expect(getToken).not.toHaveBeenCalled();
  });

  it("an unreadable global state entry never falls back to the owner", async () => {
    const deps = makeDeps();
    const s = "unreadable-state-abcdefghij";
    await deps.kv.set(oauthKey(s), "{bad");
    await deps.kv.set(`t:conn:google:state:${s}`, VERIFIER, { exSeconds: 600 });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const getToken = fakeGoogle("x@example.com");
    expect((await completeConnect(deps, "google", new URLSearchParams({ code: "c", state: s }))).code).toBe("expired");
    expect(getToken).not.toHaveBeenCalled();
  });

  it("a cancelled callback still burns the tenant's state", async () => {
    const deps = makeDeps();
    const { record, cdeps } = await customer(deps);
    const state = await issueOAuthState(cdeps, "google", VERIFIER);
    expect((await completeConnect(deps, "google", new URLSearchParams({ error: "access_denied", state }))).code).toBe("cancelled");
    expect(deps.kv.keys().some((k) => k.startsWith(`${record.prefix}:conn:google:state:`))).toBe(false);
  });

  it("a ticket for a customer tenant needs a tenant id; legacy tickets are owner-prefix only", async () => {
    const deps = makeDeps();
    const { cdeps } = await customer(deps);
    await expect(issueConnectTicket(deps, { ...cdeps, tenant: { id: null, prefix: cdeps.tenant.prefix } }, "google")).rejects.toThrow(/tenant id/);
    await expect(issueOAuthState({ ...cdeps, tenant: { id: null, prefix: cdeps.tenant.prefix } }, "google", VERIFIER)).rejects.toThrow(/tenant id/);
  });
});

describe("/api/google/connect alias is gone", () => {
  it("has no route file and is no longer public in middleware", async () => {
    expect(() => statSync(join(__dirname, "..", "src/app/api/google/connect"))).toThrow();
    const res = await middleware(new NextRequest("https://brain.example.com/api/google/connect"));
    expect(res.headers.get("x-middleware-next")).toBeNull();
    // The registered redirect URI stays public.
    expect((await middleware(new NextRequest("https://brain.example.com/api/google/callback"))).headers.get("x-middleware-next")).toBe("1");
  });
});

describe("static: every OAuth flow writes its state through issueOAuthState", () => {
  it("no source file outside connect-legs.ts calls connections.issueState / googleTokens.issueState", () => {
    const root = join(__dirname, "..", "src");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.tsx?$/.test(name) && !p.endsWith("platform/connect-legs.ts")) {
          // Any call to an `issueState` method (direct, optional-chained or split over lines); the
          // ConnectionStore method definition itself is the only allowed occurrence.
          const src = readFileSync(p, "utf8");
          const calls = src.match(/[.?]\s*issueState\s*\(/g) ?? [];
          if (calls.length > 0) offenders.push(p);
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});
