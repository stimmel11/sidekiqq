import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDeps } from "@/lib/deps";
import { authenticatePrincipal, requireOwnerOrSession, requireOwnerOrSessionTenant } from "@/lib/auth";
import { sha256 } from "@/lib/crypto";
import { startGoogleSignIn } from "@/lib/dashboard/google-signin";
import { SESSION_COOKIE } from "@/lib/dashboard/session";
import { globalKey } from "@/lib/platform/keys";
import {
  isOwnerSession,
  issueSession,
  liveSessionByHash,
  loadSession,
  revokeAllSessions,
  revokeSessionId,
  sessionHash,
  sessionScope,
  sessionSignedOutSince,
} from "@/lib/platform/sessions";
import { makeDeps, req, type TestDeps } from "./fakes";

/**
 * Customer sessions, slice 1 (accounts A3, docs/WEBAPP.md §4.1): the session layer knows
 * `role: "customer"` with a per-tenant index and cutoff, and every existing reader refuses it.
 * (Since customer session readers slice 1, `withPrincipal` and the session pair-code route route a
 * customer session to its own active customer tenant: test/customer-principal.test.ts.)
 */

const SECRET = "test-session-secret-0123456789abcdef";
const SAME = { origin: "http://localhost:3000", "sec-fetch-site": "same-origin" };
const T1 = "t_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const T2 = "t_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const ownerIndex = globalKey("sess", "index", "owner");
const custIndex = (t: string) => globalKey("sess", "index", "customer", t);
const custCutoff = (t: string) => globalKey("sess", "cutoff", "customer", t);

const jar = new Map<string, { value: string; options?: unknown }>();
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) => (jar.has(n) ? { name: n, value: jar.get(n)!.value } : undefined),
    set: (n: string, value: string, options?: unknown) => jar.set(n, { value, options }),
    delete: (n: string) => jar.delete(n),
  }),
  headers: async () => new Headers(),
}));

beforeEach(() => {
  jar.clear();
  process.env.SESSION_SECRET = SECRET;
  process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
});
afterEach(() => {
  delete process.env.SESSION_SECRET;
  delete process.env.TOKEN_ENCRYPTION_KEY;
  vi.restoreAllMocks();
  setDeps(null);
});

function setup(): TestDeps {
  const deps = makeDeps();
  setDeps(deps);
  return deps;
}
const later = (deps: TestDeps, ms: number) => deps.setNow(new Date(deps.clock().getTime() + ms));
const customer = (deps: TestDeps, tenantId = T1) => issueSession(deps.kv, SECRET, { role: "customer", tenantId, now: deps.clock() });
const cookieOf = (value: string) => `${SESSION_COOKIE}=${value}`;

describe("customer session records", () => {
  it("issues and loads a customer session that names its tenant, indexed per tenant only", async () => {
    const deps = setup();
    const { value, session } = await customer(deps);
    expect(session).toMatchObject({ role: "customer", tenantId: T1 });
    expect(await loadSession(deps.kv, value, SECRET, deps.clock())).toMatchObject({ role: "customer", tenantId: T1, nonce: session.nonce });
    expect(Object.keys(await deps.kv.hgetall(custIndex(T1)))).toEqual([sessionHash(session.nonce)]);
    expect(await deps.kv.hgetall(ownerIndex)).toEqual({});
    expect(await deps.kv.hgetall(custIndex(T2))).toEqual({});
    expect(sessionScope(session)).toEqual({ role: "customer", tenantId: T1 });
    expect(isOwnerSession(session)).toBe(false);
  });

  it("refuses to issue a customer session without a valid tenant id, and writes nothing", async () => {
    const deps = setup();
    const set = vi.spyOn(deps.kv, "set");
    for (const tenantId of ["", "t_short", "sk", "t_AAAAAAAAAAAAAAAAAAAAAAAAAA", "../owner", `${T1}:x`]) {
      await expect(issueSession(deps.kv, SECRET, { role: "customer", tenantId, now: deps.clock() })).rejects.toThrow();
    }
    expect(set).not.toHaveBeenCalled();
    await expect(issueSession(deps.kv, SECRET, { role: "customer", tenantId: null as unknown as string, now: deps.clock() })).rejects.toThrow();
  });

  it("a stored customer record with a missing or malformed tenant id is refused", async () => {
    const deps = setup();
    const { value, session } = await customer(deps);
    const key = globalKey("sess", sha256(session.nonce));
    const record = JSON.parse((await deps.kv.get(key))!);
    for (const tenantId of [null, "owner", "t_x", `${T1}:index`]) {
      await deps.kv.set(key, JSON.stringify({ ...record, tenantId }));
      expect(await loadSession(deps.kv, value, SECRET, deps.clock())).toBeNull();
      expect(await liveSessionByHash(deps.kv, sessionHash(session.nonce), deps.clock())).toBeNull();
    }
    await deps.kv.set(key, JSON.stringify({ ...record, role: "admin" }));
    expect(await loadSession(deps.kv, value, SECRET, deps.clock())).toBeNull();
  });

  it("owner sessions are unchanged: role owner, nullable tenant, owner index", async () => {
    const deps = setup();
    const { value, session } = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    expect(session).toMatchObject({ role: "owner", tenantId: null });
    expect(isOwnerSession(await loadSession(deps.kv, value, SECRET, deps.clock()))).toBe(true);
    expect(Object.keys(await deps.kv.hgetall(ownerIndex))).toEqual([sessionHash(session.nonce)]);
  });
});

describe("per-tenant sign out everywhere", () => {
  it("a customer tenant's cutoff signs out only that tenant", async () => {
    const deps = setup();
    const a = await customer(deps, T1);
    const b = await customer(deps, T2);
    const owner = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    later(deps, 1000);
    expect(await revokeAllSessions(deps.kv, { role: "customer", tenantId: T1 }, deps.clock())).toBe(1);
    expect(await deps.kv.get(custCutoff(T1))).not.toBeNull();
    expect(await deps.kv.get(globalKey("sess", "cutoff", "owner"))).toBeNull();
    expect(await loadSession(deps.kv, a.value, SECRET, deps.clock())).toBeNull();
    expect(await loadSession(deps.kv, b.value, SECRET, deps.clock())).toMatchObject({ tenantId: T2 });
    expect(await loadSession(deps.kv, owner.value, SECRET, deps.clock())).toMatchObject({ role: "owner" });
    expect(await deps.kv.hgetall(custIndex(T1))).toEqual({});
    expect(Object.keys(await deps.kv.hgetall(custIndex(T2)))).toHaveLength(1);
  });

  it("the owner's sign out everywhere leaves customer sessions alone", async () => {
    const deps = setup();
    const a = await customer(deps);
    later(deps, 1000);
    await revokeAllSessions(deps.kv, { role: "owner" }, deps.clock());
    expect(await loadSession(deps.kv, a.value, SECRET, deps.clock())).toMatchObject({ role: "customer" });
    expect(await liveSessionByHash(deps.kv, sessionHash(a.session.nonce), deps.clock())).toEqual({ role: "customer", tenantId: T1 });
  });

  it("a customer cutoff that is unreadable refuses that tenant only (fails closed)", async () => {
    const deps = setup();
    const a = await customer(deps, T1);
    const b = await customer(deps, T2);
    await deps.kv.set(custCutoff(T1), "not-a-date");
    expect(await loadSession(deps.kv, a.value, SECRET, deps.clock())).toBeNull();
    expect(await liveSessionByHash(deps.kv, sessionHash(a.session.nonce), deps.clock())).toBeNull();
    expect(await loadSession(deps.kv, b.value, SECRET, deps.clock())).not.toBeNull();
  });

  it("revoking one customer session drops its entry from its own tenant's index", async () => {
    const deps = setup();
    const a = await customer(deps, T1);
    const keep = await customer(deps, T1);
    await revokeSessionId(deps.kv, a.session.nonce);
    expect(await loadSession(deps.kv, a.value, SECRET, deps.clock())).toBeNull();
    expect(Object.keys(await deps.kv.hgetall(custIndex(T1)))).toEqual([sessionHash(keep.session.nonce)]);
  });

  it("sweeps a customer index entry whose record already expired (no owner-index fallback)", async () => {
    const deps = setup();
    const a = await customer(deps, T1);
    await deps.kv.del(globalKey("sess", sha256(a.session.nonce)));
    await revokeAllSessions(deps.kv, { role: "customer", tenantId: T1 }, deps.clock());
    expect(await deps.kv.hgetall(custIndex(T1))).toEqual({});
  });

  it("refuses a scope with an invalid tenant id instead of building a key from it", async () => {
    const deps = setup();
    await expect(revokeAllSessions(deps.kv, { role: "customer", tenantId: "owner" }, deps.clock())).rejects.toThrow();
    await expect(revokeAllSessions(deps.kv, { role: "customer", tenantId: `${T1}:x` }, deps.clock())).rejects.toThrow();
    expect(await deps.kv.get(globalKey("sess", "cutoff", "customer", "owner"))).toBeNull();
  });

  it("sessionSignedOutSince uses the session's own scope", async () => {
    const deps = setup();
    const a = await customer(deps, T1);
    const scope = { role: "customer", tenantId: T1 } as const;
    expect(await sessionSignedOutSince(deps.kv, a.session.nonce, scope)).toBe(false);
    // The owner's cutoff doesn't sign a customer out.
    later(deps, 1000);
    await revokeAllSessions(deps.kv, { role: "owner" }, deps.clock());
    expect(await sessionSignedOutSince(deps.kv, a.session.nonce, scope)).toBe(false);
    // Asked for another scope than the record's: signed out (fails closed).
    expect(await sessionSignedOutSince(deps.kv, a.session.nonce, { role: "customer", tenantId: T2 })).toBe(true);
    expect(await sessionSignedOutSince(deps.kv, a.session.nonce)).toBe(true);
    // Its own tenant's cutoff does.
    await revokeAllSessions(deps.kv, scope, deps.clock());
    expect(await sessionSignedOutSince(deps.kv, a.session.nonce, scope)).toBe(true);
  });
});

describe("existing readers accept owner sessions only", () => {
  it("withPrincipal refuses a customer session whose tenant has no record (no web device is minted; routing is in customer-principal.test.ts)", async () => {
    const deps = setup();
    const { value } = await customer(deps);
    await expect(authenticatePrincipal(req("GET", "/api/drafts", { headers: { cookie: cookieOf(value) } }), deps)).rejects.toMatchObject({ status: 401 });
    await expect(authenticatePrincipal(req("POST", "/api/drafts/x/discard", { headers: { cookie: cookieOf(value), ...SAME } }), deps)).rejects.toMatchObject({ status: 401 });
    const devices = await deps.repos.devices.list();
    expect(devices.filter((d) => d.kind === "web")).toEqual([]);
  });

  it("owner routes refuse a customer session", async () => {
    const deps = setup();
    const { value } = await customer(deps);
    await expect(requireOwnerOrSession(req("GET", "/api/connections", { headers: { cookie: cookieOf(value) } }))).rejects.toMatchObject({ status: 401 });
    await expect(
      requireOwnerOrSessionTenant(req("POST", "/api/devices/pair-code", { headers: { cookie: cookieOf(value), ...SAME } }), deps),
    ).rejects.toMatchObject({ status: 401 });
  });

  it("dashboard pages and actions don't see a customer session", async () => {
    const deps = setup();
    const { value } = await customer(deps);
    jar.set(SESSION_COOKIE, { value });
    const { currentSession, hasOwnerSession } = await import("@/lib/dashboard/owner");
    expect(await currentSession()).toBeNull();
    expect(await hasOwnerSession()).toBe(false);
    void deps;
  });

  it("an owner session still works through the same readers (positive control)", async () => {
    const deps = setup();
    const { value } = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    const { device } = await authenticatePrincipal(req("GET", "/api/drafts", { headers: { cookie: cookieOf(value) } }), deps);
    expect(device.kind).toBe("web");
    const post = await authenticatePrincipal(req("POST", "/api/drafts/x/discard", { headers: { cookie: cookieOf(value), ...SAME } }), deps);
    expect(post.via).toBe("session");
    expect(await requireOwnerOrSession(req("GET", "/api/connections", { headers: { cookie: cookieOf(value) } }))).toBe("session");
    const pair = await requireOwnerOrSessionTenant(req("POST", "/api/devices/pair-code", { headers: { cookie: cookieOf(value), ...SAME } }), deps);
    expect(pair.via).toBe("session");
    jar.set(SESSION_COOKIE, { value });
    const { currentSession, hasOwnerSession } = await import("@/lib/dashboard/owner");
    expect(await currentSession()).toMatchObject({ role: "owner" });
    expect(await hasOwnerSession()).toBe(true);
  });

  it("Google linking refuses to start from a customer session", async () => {
    const deps = setup();
    process.env.GOOGLE_SIGNIN = "on";
    process.env.GOOGLE_CLIENT_ID = "client-id.apps.googleusercontent.com";
    process.env.GOOGLE_CLIENT_SECRET = "client-secret";
    process.env.APP_URL = "https://app.example.com";
    try {
      const { session } = await customer(deps);
      expect(await startGoogleSignIn(deps, { purpose: "link", session, ip: "1.2.3.4" })).toEqual({ ok: false, error: "failed" });
      await deps.tenants.ensureOwnerTenant();
      const owner = await issueSession(deps.kv, SECRET, { now: deps.clock() });
      expect((await startGoogleSignIn(deps, { purpose: "link", session: owner.session, ip: "1.2.3.4" })).ok).toBe(true);
    } finally {
      for (const k of ["GOOGLE_SIGNIN", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "APP_URL"]) delete process.env[k];
    }
  });
});
