import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDeps } from "@/lib/deps";
import { authenticatePrincipal, requireOwnerOrSession } from "@/lib/auth";
import { LEGACY_SESSION_COOKIE, SESSION_COOKIE, SESSION_MAX_SECONDS } from "@/lib/dashboard/session";
import { endAllWebSessions, SessionEndedError, sessionWebDevice } from "@/lib/dashboard/web-device";
import { globalKey } from "@/lib/platform/keys";
import { issueSession, loadSession, revokeAllSessions, revokeSessionId, sessionHash, sessionSignedOutSince } from "@/lib/platform/sessions";
import { ownerTenantDeps } from "@/lib/tenancy";
import { makeDeps, req, type TestDeps } from "./fakes";

/** "Sign out everywhere" (docs/WEBAPP.md §4, accounts A3): per-role session index + cutoff, browser devices revoked. */

const SECRET = "test-session-secret-0123456789abcdef";
const SAME = { origin: "http://localhost:3000", "sec-fetch-site": "same-origin" };
const OWNER = { role: "owner" } as const;
const INDEX = globalKey("sess", "index", "owner");
const CUTOFF = globalKey("sess", "cutoff", "owner");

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
const cookieOf = (value: string) => `${SESSION_COOKIE}=${value}`;
const browser = (deps: TestDeps, value: string) => authenticatePrincipal(req("GET", "/api/drafts", { headers: { cookie: cookieOf(value) } }), deps);

describe("session index and cutoff", () => {
  it("every issued owner session is indexed by its hash (never the id), with its absolute expiry", async () => {
    const deps = setup();
    const a = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    const b = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    const index = await deps.kv.hgetall(INDEX);
    expect(Object.keys(index).sort()).toEqual([sessionHash(a.session.nonce), sessionHash(b.session.nonce)].sort());
    expect(index[sessionHash(a.session.nonce)]).toBe(a.session.expiresAt.toISOString());
    expect(JSON.stringify(index)).not.toContain(a.session.nonce);
  });

  it("issuing drops index entries past their cap; revoking one session drops its entry", async () => {
    const deps = setup();
    const old = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    const kept = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    await revokeSessionId(deps.kv, kept.session.nonce);
    expect(Object.keys(await deps.kv.hgetall(INDEX))).toEqual([sessionHash(old.session.nonce)]);
    later(deps, SESSION_MAX_SECONDS * 1000 + 1000);
    const fresh = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    expect(Object.keys(await deps.kv.hgetall(INDEX))).toEqual([sessionHash(fresh.session.nonce)]);
  });

  it("a failed index write still issues the session (the cutoff covers it)", async () => {
    const deps = setup();
    vi.spyOn(deps.kv, "hset").mockRejectedValueOnce(new Error("redis down"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const a = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    expect(await loadSession(deps.kv, a.value, SECRET, deps.clock())).not.toBeNull();
    expect(await deps.kv.hgetall(INDEX)).toEqual({});
    later(deps, 1000);
    await revokeAllSessions(deps.kv, OWNER, deps.clock());
    expect(await loadSession(deps.kv, a.value, SECRET, deps.clock())).toBeNull();
  });

  it("revokeAllSessions refuses every earlier session, indexed or not, and revokes the indexed records", async () => {
    const deps = setup();
    const a = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    const b = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    await deps.kv.hdel(INDEX, sessionHash(b.session.nonce)); // e.g. issued before the index existed
    later(deps, 1000);
    expect(await revokeAllSessions(deps.kv, OWNER, deps.clock())).toBe(1);
    expect(await deps.kv.get(globalKey("sess", sessionHash(a.session.nonce)))).toBeNull();
    expect(await deps.kv.get(globalKey("sess", "revoked", sessionHash(a.session.nonce)))).toBe("1");
    expect(await loadSession(deps.kv, a.value, SECRET, deps.clock())).toBeNull();
    expect(await loadSession(deps.kv, b.value, SECRET, deps.clock())).toBeNull();
    expect(await deps.kv.hgetall(INDEX)).toEqual({});
    // The cutoff outlives every session it covers.
    later(deps, SESSION_MAX_SECONDS * 1000 - 2000);
    expect(await deps.kv.get(CUTOFF)).not.toBeNull();
  });

  it("a sign-in after the cutoff works; one at the same instant does not", async () => {
    const deps = setup();
    await revokeAllSessions(deps.kv, OWNER, deps.clock());
    const same = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    expect(await loadSession(deps.kv, same.value, SECRET, deps.clock())).toBeNull();
    later(deps, 1);
    const next = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    expect(await loadSession(deps.kv, next.value, SECRET, deps.clock())).not.toBeNull();
  });

  it("fails closed: an unreadable cutoff or a store error reading it refuses the session", async () => {
    const deps = setup();
    const a = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    await deps.kv.set(CUTOFF, "not a date");
    expect(await loadSession(deps.kv, a.value, SECRET, deps.clock())).toBeNull();
    await deps.kv.del(CUTOFF);
    expect(await loadSession(deps.kv, a.value, SECRET, deps.clock())).not.toBeNull();
    const get = deps.kv.get.bind(deps.kv);
    vi.spyOn(deps.kv, "get").mockImplementation(async (k) => {
      if (k === CUTOFF) throw new Error("redis down");
      return get(k);
    });
    expect(await loadSession(deps.kv, a.value, SECRET, deps.clock())).toBeNull();
  });

  it("throws (nothing signed out) when the cutoff can't be written", async () => {
    const deps = setup();
    const a = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    vi.spyOn(deps.kv, "set").mockRejectedValueOnce(new Error("redis down"));
    await expect(revokeAllSessions(deps.kv, OWNER, deps.clock())).rejects.toThrow();
    expect(await loadSession(deps.kv, a.value, SECRET, deps.clock())).not.toBeNull();
  });
});

describe("endAllWebSessions", () => {
  it("revokes every browser's web device and push subscription, leaves native devices alone", async () => {
    const deps = setup();
    const a = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    const b = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    const da = (await browser(deps, a.value)).device;
    const db = (await browser(deps, b.value)).device;
    const owner = await ownerTenantDeps(deps);
    const { device: phone } = await owner.repos.devices.create("phone", "Pixel");
    const { device: stray } = await owner.repos.devices.create("web", "Not indexed");
    const clear = vi.spyOn(owner.webPushSubs, "clear");
    expect(await endAllWebSessions(owner)).toEqual({ revoked: 3, failed: 0 });
    for (const id of [da.id, db.id, stray.id]) expect((await owner.repos.devices.get(id))?.revoked, id).toBe(true);
    expect((await owner.repos.devices.get(phone.id))?.revoked).toBe(false);
    expect(clear.mock.calls.map((c) => c[0]).sort()).toEqual([da.id, db.id, stray.id].sort());
    expect(await deps.kv.hgetall(`${owner.tenant.prefix}:dashboard:web-sessions`)).toEqual({});
    // The ended markers refuse the cookies on the API routes even without the session cutoff.
    await expect(browser(deps, a.value)).rejects.toMatchObject({ status: 401 });
    await expect(browser(deps, b.value)).rejects.toMatchObject({ status: 401 });
  });
});

describe("races and partial failures", () => {
  it("a browser that loaded its session before the sign-out and mints its device after it gets no live device", async () => {
    const deps = setup();
    const a = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    const loaded = (await loadSession(deps.kv, a.value, SECRET, deps.clock()))!;
    later(deps, 1000);
    const owner = await ownerTenantDeps(deps);
    await revokeAllSessions(deps.kv, OWNER, deps.clock());
    await endAllWebSessions(owner);
    await expect(sessionWebDevice(owner, loaded, null)).rejects.toBeInstanceOf(SessionEndedError);
    const live = (await owner.repos.devices.list()).filter((d) => d.kind === "web" && !d.revoked);
    expect(live).toEqual([]);
  });

  it("sessionSignedOutSince fails closed and needs a cutoff before a missing record counts", async () => {
    const deps = setup();
    const a = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    expect(await sessionSignedOutSince(deps.kv, a.session.nonce)).toBe(false);
    expect(await sessionSignedOutSince(deps.kv, "unknown-id")).toBe(false);
    later(deps, 1000);
    await revokeAllSessions(deps.kv, OWNER, deps.clock());
    expect(await sessionSignedOutSince(deps.kv, "unknown-id")).toBe(true);
    const b = await issueSession(deps.kv, SECRET, { now: new Date(deps.clock().getTime() + 1) });
    expect(await sessionSignedOutSince(deps.kv, b.session.nonce)).toBe(false);
    vi.spyOn(deps.kv, "get").mockRejectedValue(new Error("redis down"));
    expect(await sessionSignedOutSince(deps.kv, b.session.nonce)).toBe(true);
  });

  it("one device's store error doesn't stop the sweep of the others", async () => {
    const deps = setup();
    const owner = await ownerTenantDeps(deps);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const s = await issueSession(deps.kv, SECRET, { now: deps.clock() });
      ids.push((await browser(deps, s.value)).device.id);
    }
    const revoke = owner.repos.devices.revoke.bind(owner.repos.devices);
    vi.spyOn(owner.repos.devices, "revoke").mockImplementation(async (id) => {
      if (id === ids[1]) throw new Error("redis down");
      return revoke(id);
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await endAllWebSessions(owner);
    expect(result.failed).toBeGreaterThan(0);
    expect((await owner.repos.devices.get(ids[0]!))?.revoked).toBe(true);
    expect((await owner.repos.devices.get(ids[2]!))?.revoked).toBe(true);
  });

  it("the cutoff never moves backwards", async () => {
    const deps = setup();
    const t = deps.clock();
    await revokeAllSessions(deps.kv, OWNER, new Date(t.getTime() + 5000));
    await revokeAllSessions(deps.kv, OWNER, t);
    expect(await deps.kv.get(CUTOFF)).toBe(new Date(t.getTime() + 5000).toISOString());
  });
});

describe("signOutEverywhere (Account screen)", () => {
  it("signs out this browser and every other one, on pages and API routes; paired devices keep working", async () => {
    const { loginWithOwnerSecret, hasOwnerSession, signOutEverywhere } = await import("@/lib/dashboard/owner");
    const deps = setup();
    const other = await issueSession(deps.kv, SECRET, { now: deps.clock() });
    const otherDevice = (await browser(deps, other.value)).device;
    await loginWithOwnerSecret(deps, process.env.OWNER_SECRET!, "1.2.3.4");
    const mine = jar.get(SESSION_COOKIE)!.value;
    const mineDevice = (await browser(deps, mine)).device;
    const owner = await ownerTenantDeps(deps);
    const { device: phone, token } = await owner.repos.devices.create("phone", "Pixel");
    jar.set(LEGACY_SESSION_COOKIE, { value: "v1.1.a.b" });
    later(deps, 1000);

    expect(await signOutEverywhere(deps)).toBe("done");

    const cleared = jar.get(SESSION_COOKIE)!;
    expect(cleared.value).toBe("");
    expect(cleared.options).toMatchObject({ secure: true, path: "/", maxAge: 0 });
    expect(jar.has(LEGACY_SESSION_COOKIE)).toBe(false);
    for (const value of [mine, other.value]) {
      jar.set(SESSION_COOKIE, { value }); // a copy of the cookie
      expect(await hasOwnerSession()).toBe(false);
      await expect(requireOwnerOrSession(req("GET", "/api/connections", { headers: { cookie: cookieOf(value) } }))).rejects.toMatchObject({ status: 401 });
      await expect(authenticatePrincipal(req("POST", "/api/drafts/x/discard", { headers: { cookie: cookieOf(value), ...SAME } }), deps)).rejects.toMatchObject({ status: 401 });
    }
    for (const id of [mineDevice.id, otherDevice.id]) expect((await owner.repos.devices.get(id))?.revoked).toBe(true);
    expect((await owner.repos.devices.get(phone.id))?.revoked).toBe(false);
    expect((await authenticatePrincipal(req("GET", "/api/drafts", { headers: { authorization: `Bearer ${token}` } }), deps)).device.id).toBe(phone.id);

    // Signing in again afterwards works.
    later(deps, 1000);
    jar.clear();
    expect(await loginWithOwnerSecret(deps, process.env.OWNER_SECRET!, "1.2.3.4")).toEqual({ ok: true });
    expect(await hasOwnerSession()).toBe(true);
  });

  it("returns false and keeps the cookie when the cutoff can't be written", async () => {
    const { loginWithOwnerSecret, hasOwnerSession, signOutEverywhere } = await import("@/lib/dashboard/owner");
    const deps = setup();
    await loginWithOwnerSecret(deps, process.env.OWNER_SECRET!, "1.2.3.4");
    const mine = jar.get(SESSION_COOKIE)!.value;
    const set = deps.kv.set.bind(deps.kv);
    vi.spyOn(deps.kv, "set").mockImplementation(async (k, v, o) => {
      if (k === CUTOFF) throw new Error("redis down");
      return set(k, v, o);
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await signOutEverywhere(deps)).toBe("failed");
    expect(jar.get(SESSION_COOKIE)!.value).toBe(mine);
    expect(await hasOwnerSession()).toBe(true);
  });

  it("still signs everyone out when revoking browser devices fails", async () => {
    const { loginWithOwnerSecret, hasOwnerSession, signOutEverywhere } = await import("@/lib/dashboard/owner");
    const deps = setup();
    await loginWithOwnerSecret(deps, process.env.OWNER_SECRET!, "1.2.3.4");
    const mine = jar.get(SESSION_COOKIE)!.value;
    await browser(deps, mine);
    later(deps, 1000);
    vi.spyOn(deps.kv, "hgetall").mockRejectedValue(new Error("redis down"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await signOutEverywhere(deps)).toBe("partial");
    jar.set(SESSION_COOKIE, { value: mine });
    expect(await hasOwnerSession()).toBe(false);
  });
});

describe("Account screen notice", () => {
  it("has a fixed text for a failed sign-out everywhere", async () => {
    const { accountNotice } = await import("@/lib/dashboard/account");
    expect(accountNotice({ error: "signout" })).toEqual({ tone: "danger", text: expect.stringContaining("sign out everywhere") });
  });
});
