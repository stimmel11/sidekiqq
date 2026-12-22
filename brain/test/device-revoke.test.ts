import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDeps } from "@/lib/deps";
import { authenticatePrincipal, requireOwnerOrSession } from "@/lib/auth";
import { draftFingerprint } from "@/lib/confirmation";
import { invokeCapability } from "@/lib/connectors/invoke";
import { sha256 } from "@/lib/crypto";
import { SESSION_COOKIE } from "@/lib/dashboard/session";
import { signSession } from "./session-helpers";
import { endDeviceSession, isSessionEnded } from "@/lib/dashboard/web-device";
import { revokeDevice } from "@/lib/devices";
import { DeviceSummarySchema, RevokeDeviceResponseSchema } from "@/lib/models";
import { globalKey } from "@/lib/platform/keys";
import { deliverAlert } from "@/lib/push/alerts";
import { ownerTenantDeps } from "@/lib/tenancy";
import { GET as list } from "@/app/api/devices/route";
import { POST as revoke } from "@/app/api/devices/[id]/revoke/route";
import { POST as approve } from "@/app/api/drafts/[id]/approve/route";
import { GET as commitments } from "@/app/api/commitments/route";
import { middleware } from "@/middleware";
import { makeDeps, pairDevice, params, req, type TestDeps } from "./fakes";

/** GET /api/devices and POST /api/devices/:id/revoke (QA M3; last piece of web app slice 3). */

const SESSION_SECRET = "test-session-secret-0123456789abcdef";
const SECRET = { "x-owner-secret": process.env.OWNER_SECRET! };
const SAME = { origin: "http://localhost:3000", "sec-fetch-site": "same-origin" };
const SUB = { endpoint: "https://web.push.apple.com/QGuQyavXutnMH3", keys: { p256dh: Buffer.concat([Buffer.from([4]), randomBytes(64)]).toString("base64url"), auth: randomBytes(16).toString("base64url") } };
const ALERT = { title: "Dana", body: "Wants the proposal", data: { kind: "email" } };

beforeEach(() => {
  process.env.SESSION_SECRET = SESSION_SECRET;
  process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
});
afterEach(() => {
  delete process.env.SESSION_SECRET;
  delete process.env.TOKEN_ENCRYPTION_KEY;
  vi.restoreAllMocks();
});

function setup(): TestDeps {
  const deps = makeDeps();
  setDeps(deps);
  return deps;
}

/** A signed-in browser with its own `web` device. */
async function browser(deps: TestDeps) {
  const t = await signSession(deps, SESSION_SECRET);
  const cookie = `${SESSION_COOKIE}=${t.value}`;
  const session = t.session;
  const { device } = await authenticatePrincipal(req("GET", "/api/drafts", { headers: { cookie } }), deps);
  return { cookie, session, device };
}

const doRevoke = (id: string, headers: Record<string, string> = SECRET) => revoke(req("POST", `/api/devices/${id}/revoke`, { headers }), params({ id }));
const doList = (headers: Record<string, string> = SECRET) => list(req("GET", "/api/devices", { headers }), params({}));

describe("who may list and revoke", () => {
  it("only the owner secret: no credential, a device token and a dashboard cookie are all refused", async () => {
    const deps = setup();
    const { token, device } = await pairDevice(deps, "phone");
    const b = await browser(deps);
    for (const headers of [{}, { authorization: `Bearer ${token}` }, { cookie: b.cookie, ...SAME }, { "x-owner-secret": "wrong" }] as Record<string, string>[]) {
      expect((await doList(headers)).status).toBe(401);
      expect((await doRevoke(device.id, headers)).status).toBe(401);
    }
    expect((await deps.repos.devices.get(device.id))?.revoked).toBe(false);
    // The edge filter doesn't let a bare cookie through to either path.
    for (const [method, path] of [["GET", "/api/devices"], ["POST", `/api/devices/${device.id}/revoke`]] as const) {
      expect(middleware(req(method, path, { headers: { cookie: b.cookie } }))).toMatchObject({ status: 401 });
    }
  });

  it("an unknown or malformed id is 404", async () => {
    setup();
    for (const id of ["dev_missing", "../x", "a".repeat(65)]) expect((await doRevoke(id)).status, id).toBe(404);
  });
});

describe("GET /api/devices", () => {
  it("lists live devices, latest activity first, without any secret", async () => {
    const deps = setup();
    const phone = await pairDevice(deps, "phone");
    const watch = await pairDevice(deps, "watch");
    const gone = await pairDevice(deps, "glasses");
    await deps.repos.devices.revoke(gone.device.id);
    await deps.repos.devices.setFcmToken(phone.device.id, "fcm-secret-token", "Pixel 8");
    const b = await browser(deps);
    await deps.webPushSubs.set(b.device.id, SUB);
    await deps.kv.hset(`${deps.tenant.prefix}:devices`, watch.device.id, JSON.stringify({ ...watch.device, lastSeenAt: "2099-01-01T00:00:00.000Z" }));

    const res = await doList();
    expect(res.status).toBe(200);
    const text = await res.text();
    const { items } = JSON.parse(text) as { items: unknown[] };
    const rows = items.map((i) => DeviceSummarySchema.strict().parse(i));
    expect(rows[0]!.id).toBe(watch.device.id);
    expect(new Map(rows.map((r) => [r.id, r.alerts]))).toEqual(new Map([[watch.device.id, false], [phone.device.id, true], [b.device.id, true]]));
    for (const secret of ["fcm-secret-token", SUB.endpoint, phone.token, sha256(phone.token), "tokenHash"]) expect(text).not.toContain(secret);
  });
});

describe("revoking a paired device", () => {
  it("kills its token and alerts, removes both token indexes, and leaves other devices alone", async () => {
    const deps = setup();
    const owner = await ownerTenantDeps(deps);
    const lost = await owner.repos.devices.create("phone", "Lost phone");
    const kept = await owner.repos.devices.create("phone", "New phone");
    await owner.repos.devices.setFcmToken(lost.device.id, "fcm-lost", "a");
    await owner.repos.devices.setFcmToken(kept.device.id, "fcm-kept", "b");
    expect(await deps.kv.get(globalKey("devtok", sha256(lost.token)))).not.toBeNull();

    const res = await doRevoke(lost.device.id);
    expect(res.status).toBe(200);
    expect(RevokeDeviceResponseSchema.strict().parse(await res.json())).toEqual({ ok: true });

    const call = (token: string) => commitments(req("GET", "/api/commitments", { token }), params({}));
    expect((await call(lost.token)).status).toBe(401);
    expect((await call(kept.token)).status).toBe(200);
    expect(await deps.kv.get(globalKey("devtok", sha256(lost.token)))).toBeNull();
    expect(await deps.kv.get(`${deps.tenant.prefix}:devtok:${sha256(lost.token)}`)).toBeNull();
    expect(await deps.repos.devices.pushTokens()).toEqual(["fcm-kept"]);
    expect(((await (await doList()).json()) as { items: { id: string }[] }).items.map((i) => i.id)).toEqual([kept.device.id]);
  });

  it("a revoked device can't approve a draft", async () => {
    const deps = setup();
    const { token, device } = await pairDevice(deps, "phone");
    const out = await invokeCapability(deps, "email.draft", { to: ["dana@acme.com"], subject: "Proposal", body: "Here it is." }, { caller: "ask" });
    await doRevoke(device.id);
    expect((await approve(req("POST", "/x", { token }), params({ id: out.draftId }))).status).toBe(401);
    expect(deps.sender.sendDraft).not.toHaveBeenCalled();
  });

  it("is repeatable", async () => {
    const deps = setup();
    const { device } = await pairDevice(deps, "watch");
    expect((await doRevoke(device.id)).status).toBe(200);
    const again = await doRevoke(device.id);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true });
  });

  it("stays revoked when a slow request writes its old copy back after the revoke returned", async () => {
    const deps = setup();
    const { device, token } = await pairDevice(deps, "phone");
    await deps.repos.devices.setFcmToken(device.id, "fcm-lost", "a");
    // Hold the un-awaited "last seen" write of a request that read the record before the revoke.
    const hset = deps.kv.hset.bind(deps.kv);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const atWrite = new Promise<void>((r) => (reached = r));
    vi.spyOn(deps.kv, "hset").mockImplementationOnce(async (...args) => {
      reached();
      await held;
      return hset(...args);
    });
    const touch = deps.repos.devices.touch(device.id);
    await atWrite;
    expect((await doRevoke(device.id)).status).toBe(200);
    release();
    await touch;
    expect(JSON.parse((await deps.kv.hget(`${deps.tenant.prefix}:devices`, device.id))!).revoked).toBe(false); // the stale copy did land

    expect((await deps.repos.devices.get(device.id))?.revoked).toBe(true);
    expect(await deps.repos.devices.pushTokens()).toEqual([]);
    expect(await deps.repos.devices.findByToken(token)).toBeNull();
    expect(await (await doList()).json()).toEqual({ items: [] });
  });

  it("revokes a device paired before the global token index existed", async () => {
    const deps = setup();
    const { device, token } = await pairDevice(deps, "phone"); // legacy scope: per-prefix index only
    expect(await deps.kv.get(globalKey("devtok", sha256(token)))).toBeNull();
    await doRevoke(device.id);
    expect((await commitments(req("GET", "/api/commitments", { token }), params({}))).status).toBe(401);
    expect(await deps.kv.get(globalKey("devtok", sha256(token)))).toBeNull(); // no backfill either
  });
});

describe("revoking a browser", () => {
  it("clears its push subscription, so no alert reaches it", async () => {
    const deps = setup();
    const lost = await browser(deps);
    const kept = await browser(deps);
    const keptSub = { ...SUB, endpoint: `${SUB.endpoint}-kept` };
    await deps.webPushSubs.set(lost.device.id, SUB);
    await deps.webPushSubs.set(kept.device.id, keptSub);

    expect(await (await doRevoke(lost.device.id)).json()).toEqual({ ok: true, sessionEnded: true });
    expect(await deps.webPushSubs.get(lost.device.id)).toBeNull();
    expect(await deps.kv.get(`${deps.tenant.prefix}:webpush:ep:${sha256(SUB.endpoint)}`)).toBeNull();
    await deliverAlert(deps, ALERT);
    expect(deps.webPushFake.sent.map((s) => s.sub.endpoint)).toEqual([keptSub.endpoint]);
  });

  it("ends its dashboard sign-in everywhere; another browser stays signed in", async () => {
    const deps = setup();
    const lost = await browser(deps);
    const kept = await browser(deps);
    await doRevoke(lost.device.id);

    // Pages and server actions check isSessionEnded (via sessionNotEnded); owner routes and device routes too.
    expect(await isSessionEnded(deps, lost.session)).toBe(true);
    await expect(requireOwnerOrSession(req("GET", "/api/connections", { headers: { cookie: lost.cookie } }))).rejects.toMatchObject({ status: 401 });
    await expect(authenticatePrincipal(req("GET", "/api/drafts", { headers: { cookie: lost.cookie } }), deps)).rejects.toMatchObject({ status: 401 });
    expect(await isSessionEnded(deps, kept.session)).toBe(false);
    expect((await authenticatePrincipal(req("GET", "/api/drafts", { headers: { cookie: kept.cookie } }), deps)).device.id).toBe(kept.device.id);
    // Nothing was minted for the lost browser, and repeating the call changes nothing.
    expect((await deps.repos.devices.list()).filter((d) => !d.revoked).map((d) => d.id)).toEqual([kept.device.id]);
    expect(await (await doRevoke(lost.device.id)).json()).toEqual({ ok: true, sessionEnded: true });
  });

  it("the cookie can't approve a draft any more, even with the right fingerprint", async () => {
    const deps = setup();
    const lost = await browser(deps);
    const out = await invokeCapability(deps, "email.draft", { to: ["dana@acme.com"], subject: "Proposal", body: "Here it is." }, { caller: "ask" });
    const confirmation = draftFingerprint((await deps.repos.drafts.get(out.draftId))!);
    await doRevoke(lost.device.id);
    const res = await approve(req("POST", "/x", { headers: { cookie: lost.cookie, ...SAME }, body: { confirmation } }), params({ id: out.draftId }));
    expect(res.status).toBe(401);
    expect(deps.sender.sendDraft).not.toHaveBeenCalled();
  });

  it("says so when the sign-in behind the browser isn't on record (missing or corrupt index entry)", async () => {
    const deps = setup();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const index = `${deps.tenant.prefix}:dashboard:web-sessions`;
    for (const bad of [null, "not json", "null", JSON.stringify({ exp: "never", h: "x" }), JSON.stringify({ exp: new Date().toISOString() })]) {
      const b = await browser(deps);
      if (bad === null) await deps.kv.hdel(index, b.device.id);
      else await deps.kv.hset(index, b.device.id, bad);
      expect(await (await doRevoke(b.device.id)).json(), String(bad)).toEqual({ ok: true, sessionEnded: false });
      expect((await deps.repos.devices.get(b.device.id))?.revoked).toBe(true);
      // Repeating the call must not turn the warning into a plain ok.
      expect(await (await doRevoke(b.device.id)).json(), String(bad)).toEqual({ ok: true, sessionEnded: false });
    }
  });

  it("still warns when the first call failed after revoking the record", async () => {
    const deps = setup();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const b = await browser(deps);
    await deps.kv.hdel(`${deps.tenant.prefix}:dashboard:web-sessions`, b.device.id);
    const del = deps.kv.del.bind(deps.kv);
    let failed = false;
    vi.spyOn(deps.kv, "del").mockImplementation(async (key) => {
      if (!failed && key.includes(":webpush:dev:")) {
        failed = true;
        throw new Error("redis down");
      }
      return del(key);
    });
    expect((await doRevoke(b.device.id)).status).toBe(500);
    expect((await deps.repos.devices.get(b.device.id))?.revoked).toBe(true);
    expect(await (await doRevoke(b.device.id)).json()).toEqual({ ok: true, sessionEnded: false });
  });

  it("with no session on record, a device older than any sign-in can be has no live session", async () => {
    const deps = setup();
    const { device } = await pairDevice(deps, "web");
    const created = Date.parse(device.createdAt);
    // v2 sessions live at most 90 days from sign-in (SESSION_MAX_SECONDS).
    expect(await endDeviceSession(deps, device, { now: new Date(created + 89 * 86400_000) })).toBe(false);
    expect(await endDeviceSession(deps, device, { now: new Date(created + 91 * 86400_000) })).toBe(true);
  });

  it("a browser in use is always on record: a failed index write at first use leaves no usable device behind", async () => {
    const deps = setup();
    const index = `${deps.tenant.prefix}:dashboard:web-sessions`;
    const hset = deps.kv.hset.bind(deps.kv);
    let failed = false;
    vi.spyOn(deps.kv, "hset").mockImplementation(async (key, field, value) => {
      if (key === index && !failed) {
        failed = true;
        throw new Error("redis down");
      }
      return hset(key, field, value);
    });
    const cookie = `${SESSION_COOKIE}=${(await signSession(deps, SESSION_SECRET)).value}`;
    const call = () => authenticatePrincipal(req("GET", "/api/drafts", { headers: { cookie } }), deps);
    await expect(call()).rejects.toThrow("redis down");
    const { device } = await call();
    expect(await deps.kv.hget(index, device.id)).not.toBeNull();
    expect(await (await doRevoke(device.id)).json()).toEqual({ ok: true, sessionEnded: true });
    await expect(requireOwnerOrSession(req("GET", "/api/connections", { headers: { cookie } }))).rejects.toMatchObject({ status: 401 });
  });

  it("the ended marker outlives the cookie, and a call that failed half-way can be repeated", async () => {
    const deps = setup();
    const b = await browser(deps);
    const set = vi.spyOn(deps.kv, "set");
    const realRevoke = deps.repos.devices.revoke.bind(deps.repos.devices);
    vi.spyOn(deps.repos.devices, "revoke").mockRejectedValueOnce(new Error("redis down")).mockImplementation(realRevoke);
    await expect(endDeviceSession(deps, b.device)).rejects.toThrow("redis down");
    expect(await isSessionEnded(deps, b.session)).toBe(true); // already signed out
    const ended = set.mock.calls.find(([k]) => k.includes(":session-ended:"))!;
    expect(ended[2]!.exSeconds! * 1000).toBeGreaterThanOrEqual(b.session.expiresAt.getTime() - Date.now());
    expect(await revokeDevice(deps, b.device.id)).toEqual({ ok: true, sessionEnded: true });
    expect((await deps.repos.devices.get(b.device.id))?.revoked).toBe(true);
  });
});
