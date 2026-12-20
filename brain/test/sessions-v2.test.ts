import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDeps } from "@/lib/deps";
import { authenticatePrincipal, requireOwnerOrSession } from "@/lib/auth";
import { sha256 } from "@/lib/crypto";
import { LEGACY_SESSION_COOKIE, SESSION_COOKIE, SESSION_IDLE_SECONDS, SESSION_MAX_SECONDS } from "@/lib/dashboard/session";
import { endDeviceSession } from "@/lib/dashboard/web-device";
import { globalKey } from "@/lib/platform/keys";
import { issueSession, loadSession, revokeSessionCookie, revokeSessionId, sessionHash, SLIDE_EVERY_SECONDS } from "@/lib/platform/sessions";
import { POST as revoke } from "@/app/api/devices/[id]/revoke/route";
import { makeDeps, params, req, type TestDeps } from "./fakes";
import { signedOnly } from "./session-helpers";

/** v2 sessions (docs/WEBAPP.md §4.1, accounts A3): server-side records, sliding idle expiry, revocation. */

const SECRET = "test-session-secret-0123456789abcdef";
const DAY = 86_400_000;
const SAME = { origin: "http://localhost:3000", "sec-fetch-site": "same-origin" };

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
const at = (deps: TestDeps, ms: number) => new Date(deps.clock().getTime() + ms);
const recordKey = (value: string) => globalKey("sess", sha256(value.split(".")[1]!));

describe("session store", () => {
  it("issues a record under g:sess:<sha256(id)> (never the id itself) and loads it back", async () => {
    const deps = setup();
    const now = deps.clock();
    const { value, session } = await issueSession(deps.kv, SECRET, { tenantId: "tnt_owner", now });
    const id = value.split(".")[1]!;
    expect(session).toMatchObject({ nonce: id, role: "owner", tenantId: "tnt_owner" });
    expect(session.expiresAt.getTime() - now.getTime()).toBe(SESSION_MAX_SECONDS * 1000);
    expect(session.idleExpiresAt.getTime() - now.getTime()).toBe(SESSION_IDLE_SECONDS * 1000);
    const raw = await deps.kv.get(globalKey("sess", sessionHash(id)));
    expect(raw).not.toBeNull();
    expect(raw).not.toContain(id);
    expect(await deps.kv.get(globalKey("sess", id))).toBeNull();
    expect(await loadSession(deps.kv, value, SECRET, now)).toMatchObject({ nonce: id, tenantId: "tnt_owner" });
  });

  it("a signed cookie without a record, or with another secret, is refused", async () => {
    const deps = setup();
    expect(await loadSession(deps.kv, await signedOnly(SECRET), SECRET, deps.clock())).toBeNull();
    const { value } = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    expect(await loadSession(deps.kv, value, "another-secret-that-is-long-enough-0000", deps.clock())).toBeNull();
    expect(await loadSession(deps.kv, value, null, deps.clock())).toBeNull();
  });

  it("ends after 30 idle days; using it slides the idle expiry, at most once a day", async () => {
    const deps = setup();
    const now = deps.clock();
    const { value } = await issueSession(deps.kv, SECRET, { now });
    const set = vi.spyOn(deps.kv, "set");
    // Within the first day: no write.
    expect(await loadSession(deps.kv, value, SECRET, at(deps, SLIDE_EVERY_SECONDS * 1000 - 1000))).not.toBeNull();
    expect(set).not.toHaveBeenCalled();
    // Day 20: slides to day 50.
    deps.setNow(at(deps, 20 * DAY));
    const s = await loadSession(deps.kv, value, SECRET, deps.clock());
    expect(s?.idleExpiresAt.toISOString()).toBe(new Date(now.getTime() + 50 * DAY).toISOString());
    expect(set).toHaveBeenCalledOnce();
    // Day 45 (past the original idle expiry) it is still alive.
    deps.setNow(new Date(now.getTime() + 45 * DAY));
    expect(await loadSession(deps.kv, value, SECRET, deps.clock())).not.toBeNull();
    // Unused for 31 days after that: gone.
    deps.setNow(new Date(now.getTime() + 76 * DAY + 1000));
    expect(await loadSession(deps.kv, value, SECRET, deps.clock())).toBeNull();
  });

  it("never outlives 90 days from sign-in, however often it is used", async () => {
    const deps = setup();
    const start = deps.clock();
    const { value } = await issueSession(deps.kv, SECRET, { now: start });
    for (let d = 5; d < 90; d += 5) {
      deps.setNow(new Date(start.getTime() + d * DAY));
      const s = await loadSession(deps.kv, value, SECRET, deps.clock());
      expect(s, `day ${d}`).not.toBeNull();
      expect(s!.idleExpiresAt.getTime()).toBeLessThanOrEqual(start.getTime() + SESSION_MAX_SECONDS * 1000);
    }
    deps.setNow(new Date(start.getTime() + 90 * DAY));
    expect(await loadSession(deps.kv, value, SECRET, deps.clock())).toBeNull();
  });

  it("revoking refuses the cookie, and the marker wins over a slide that raced the revoke", async () => {
    const deps = setup();
    const { value } = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    const stored = (await deps.kv.get(recordKey(value)))!;
    expect(await revokeSessionCookie(deps.kv, value, SECRET)).toBe(true);
    expect(await deps.kv.get(recordKey(value))).toBeNull();
    expect(await loadSession(deps.kv, value, SECRET, deps.clock())).toBeNull();
    // A slide that read the record before the revoke writes it back afterwards:
    await deps.kv.set(recordKey(value), stored);
    expect(await loadSession(deps.kv, value, SECRET, deps.clock())).toBeNull();
    // Forged or unsigned cookies revoke nothing.
    expect(await revokeSessionCookie(deps.kv, "v2.nope.nope", SECRET)).toBe(false);
  });

  it("fails closed: a store error, a malformed record or a record claiming too much is refused", async () => {
    const deps = setup();
    const now = deps.clock();
    const { value } = await issueSession(deps.kv, SECRET, { now });
    vi.spyOn(deps.kv, "get").mockRejectedValueOnce(new Error("redis down"));
    expect(await loadSession(deps.kv, value, SECRET, now)).toBeNull();
    const good = JSON.parse((await deps.kv.get(recordKey(value)))!) as Record<string, unknown>;
    for (const bad of [
      "not json",
      JSON.stringify({ ...good, v: 1 }),
      JSON.stringify({ ...good, role: "customer" }),
      JSON.stringify({ ...good, absoluteExpiresAt: new Date(now.getTime() + 365 * DAY).toISOString() }),
      JSON.stringify({ ...good, idleExpiresAt: new Date(now.getTime() + 60 * DAY).toISOString() }),
    ]) {
      await deps.kv.set(recordKey(value), bad);
      expect(await loadSession(deps.kv, value, SECRET, now), bad).toBeNull();
    }
  });

  it("tolerates a few minutes of clock skew between instances", async () => {
    const deps = setup();
    const now = deps.clock();
    const { value } = await issueSession(deps.kv, SECRET, { now: new Date(now.getTime() + 2000) });
    expect(await loadSession(deps.kv, value, SECRET, now)).not.toBeNull();
  });
});

describe("owner sign-in and sign-out with v2 sessions", () => {
  it("sign-in writes a record naming the owner tenant and sets __Host-skq_session; clears the v1 cookie", async () => {
    const { loginWithOwnerSecret, currentSession } = await import("@/lib/dashboard/owner");
    const deps = setup();
    jar.set(LEGACY_SESSION_COOKIE, { value: "v1.1.a.b" });
    expect(await loginWithOwnerSecret(deps, process.env.OWNER_SECRET!, "1.2.3.4")).toEqual({ ok: true });
    expect(jar.has(LEGACY_SESSION_COOKIE)).toBe(false);
    const c = jar.get(SESSION_COOKIE)!;
    expect(c.value).toMatch(/^v2\./);
    expect(c.options).toMatchObject({ httpOnly: true, secure: true, sameSite: "strict", path: "/" });
    expect((c.options as { expires: Date }).expires.getTime() - deps.clock().getTime()).toBe(SESSION_MAX_SECONDS * 1000);
    const s = await currentSession();
    expect(s?.tenantId).toBe(await deps.tenants.ownerTenantId());
    expect(s?.tenantId).not.toBeNull();
  });

  it("no cookie is set when the record can't be written", async () => {
    const { loginWithOwnerSecret } = await import("@/lib/dashboard/owner");
    const deps = setup();
    const set = deps.kv.set.bind(deps.kv);
    vi.spyOn(deps.kv, "set").mockImplementation(async (key, v, o) => {
      if (key.includes(":g:sess:")) throw new Error("redis down");
      return set(key, v, o);
    });
    expect(await loginWithOwnerSecret(deps, process.env.OWNER_SECRET!, "1.2.3.4")).toMatchObject({ ok: false });
    expect(jar.has(SESSION_COOKIE)).toBe(false);
  });

  it("a v1 cookie no longer signs anyone in", async () => {
    const { hasOwnerSession } = await import("@/lib/dashboard/owner");
    setup();
    jar.set(SESSION_COOKIE, { value: `v1.${Math.floor(Date.now() / 1000) + 3600}.${"A".repeat(22)}.${"B".repeat(43)}` });
    expect(await hasOwnerSession()).toBe(false);
    await expect(requireOwnerOrSession(req("GET", "/api/connections", { headers: { cookie: `${SESSION_COOKIE}=${jar.get(SESSION_COOKIE)!.value}` } }))).rejects.toMatchObject({ status: 401 });
  });

  it("sign-out revokes the record server-side: a copy of the old cookie fails on pages and API routes", async () => {
    const { loginWithOwnerSecret, hasOwnerSession, logout } = await import("@/lib/dashboard/owner");
    const deps = setup();
    await loginWithOwnerSecret(deps, process.env.OWNER_SECRET!, "1.2.3.4");
    const value = jar.get(SESSION_COOKIE)!.value;
    const cookie = `${SESSION_COOKIE}=${value}`;
    // The browser's web device exists, so sign-out has a device to clean up too.
    const { device } = await authenticatePrincipal(req("GET", "/api/drafts", { headers: { cookie } }), deps);
    expect(await requireOwnerOrSession(req("GET", "/api/connections", { headers: { cookie } }))).toBe("session");
    jar.set(LEGACY_SESSION_COOKIE, { value: "v1.1.a.b" });
    await logout(deps);
    expect(jar.has(SESSION_COOKIE)).toBe(false);
    expect(jar.has(LEGACY_SESSION_COOKIE)).toBe(false);
    expect(await deps.kv.get(recordKey(value))).toBeNull();
    expect((await deps.repos.devices.get(device.id))?.revoked).toBe(true);
    jar.set(SESSION_COOKIE, { value }); // a stolen copy
    expect(await hasOwnerSession()).toBe(false);
    await expect(requireOwnerOrSession(req("GET", "/api/connections", { headers: { cookie } }))).rejects.toMatchObject({ status: 401 });
    await expect(authenticatePrincipal(req("GET", "/api/drafts", { headers: { cookie } }), deps)).rejects.toMatchObject({ status: 401 });
  });

  it("sign-out still cleans up the browser when the record was already gone", async () => {
    const { loginWithOwnerSecret, logout } = await import("@/lib/dashboard/owner");
    const deps = setup();
    await loginWithOwnerSecret(deps, process.env.OWNER_SECRET!, "1.2.3.4");
    const value = jar.get(SESSION_COOKIE)!.value;
    const { device } = await authenticatePrincipal(req("GET", "/api/drafts", { headers: { cookie: `${SESSION_COOKIE}=${value}` } }), deps);
    await deps.kv.del(recordKey(value));
    await logout(deps);
    expect((await deps.repos.devices.get(device.id))?.revoked).toBe(true);
  });
});

describe("revoking a browser's web device revokes its v2 session record", () => {
  it("POST /api/devices/:id/revoke deletes g:sess and writes the marker", async () => {
    const deps = setup();
    const { value } = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    const cookie = `${SESSION_COOKIE}=${value}`;
    const { device } = await authenticatePrincipal(req("GET", "/api/drafts", { headers: { cookie } }), deps);
    const res = await revoke(req("POST", "/x", { headers: { "x-owner-secret": process.env.OWNER_SECRET! } }), params({ id: device.id }));
    expect(await res.json()).toEqual({ ok: true, sessionEnded: true });
    expect(await deps.kv.get(recordKey(value))).toBeNull();
    expect(await loadSession(deps.kv, value, SECRET, deps.clock())).toBeNull();
    await expect(authenticatePrincipal(req("POST", "/api/drafts/x/discard", { headers: { cookie, ...SAME } }), deps)).rejects.toMatchObject({ status: 401 });
  });

  it("an index entry from before v2 (no session hash) still ends the session the old way", async () => {
    const deps = setup();
    const { value, session } = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    const { device } = await authenticatePrincipal(req("GET", "/api/drafts", { headers: { cookie: `${SESSION_COOKIE}=${value}` } }), deps);
    const owner = (await import("@/lib/tenancy")).ownerTenantDeps;
    const od = await owner(deps);
    const indexKey = `${od.tenant.prefix}:dashboard:web-sessions`;
    const entry = JSON.parse((await deps.kv.hget(indexKey, device.id))!) as { exp: string; h: string; s?: string };
    expect(entry.s).toBe(sessionHash(session.nonce));
    delete entry.s;
    await deps.kv.hset(indexKey, device.id, JSON.stringify(entry));
    expect(await endDeviceSession(od, device)).toBe(true);
    // The record stays, but the ended marker refuses the browser on the API routes.
    expect(await deps.kv.get(recordKey(value))).not.toBeNull();
    await expect(authenticatePrincipal(req("GET", "/api/drafts", { headers: { cookie: `${SESSION_COOKIE}=${value}` } }), deps)).rejects.toMatchObject({ status: 401 });
  });

  it("revokeSessionId refuses nothing it shouldn't: another session stays valid", async () => {
    const deps = setup();
    const a = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    const b = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    await revokeSessionId(deps.kv, a.session.nonce);
    expect(await loadSession(deps.kv, a.value, SECRET, deps.clock())).toBeNull();
    expect(await loadSession(deps.kv, b.value, SECRET, deps.clock())).not.toBeNull();
  });
});
