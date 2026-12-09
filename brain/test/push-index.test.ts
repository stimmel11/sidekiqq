import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { legacyOwnerScope, setDeps, tenantDeps, type Deps } from "@/lib/deps";
import { sha256, keyRingFromEnv } from "@/lib/crypto";
import { globalKey } from "@/lib/platform/keys";
import { mayDeliverTo, PushTargetIndex, tenantPrefixLookup } from "@/lib/platform/push-targets";
import { customerTenantDeps, ownerTenantDeps } from "@/lib/tenancy";
import { WebPushStore } from "@/lib/push/webpush-store";
import { DevicesRepo } from "@/lib/repos/devices";
import { deliverAlert } from "@/lib/push/alerts";
import { deliverWebPush } from "@/lib/push/web-alerts";
import { nudgeCommandTarget } from "@/lib/commands/nudge";
import { POST as register, DELETE as unregister } from "@/app/api/devices/register/route";
import type { WebPushSubscription } from "@/lib/models";
import { makeDeps, params, req, type TestDeps } from "./fakes";

/**
 * Accounts slice A2-iv (docs/WEBAPP.md §3.1, §5): the global `g:push` / `g:fcm` indexes. One push
 * target belongs to one device in one tenant; a browser or phone reused by another account never
 * gets the previous account's alerts, even when releasing the old copy failed.
 */

const KEY = randomBytes(32);
const P256DH = Buffer.concat([Buffer.from([4]), randomBytes(64)]).toString("base64url");
const AUTH = randomBytes(16).toString("base64url");
const EP = "https://fcm.googleapis.com/fcm/send/shared-browser:APA91b";
const EP2 = "https://web.push.apple.com/QGuQyavXutnMH3-other";
const sub = (endpoint = EP): WebPushSubscription => ({ endpoint, keys: { p256dh: P256DH, auth: AUTH } });

beforeEach(() => {
  process.env.TOKEN_ENCRYPTION_KEY = KEY.toString("base64");
});
afterEach(() => {
  delete process.env.TOKEN_ENCRYPTION_KEY;
  setDeps(null);
  vi.restoreAllMocks();
});

const pushKey = (endpoint: string) => globalKey("push", sha256(endpoint));
const fcmKey = (token: string) => globalKey("fcm", sha256(token));
async function rawEntry(deps: TestDeps, key: string) {
  const raw = await deps.kv.get(key);
  return raw === null ? null : JSON.parse(raw);
}

async function customer(deps: TestDeps) {
  const record = await deps.tenants.createCustomerTenant();
  return { record, cdeps: customerTenantDeps(deps, record) };
}

/** A store/repo for the same prefix that never touches the global index (a pre-A2-iv write, or a failed release). */
const unscopedSubs = (d: Deps) => new WebPushStore(d.kv, d.tenant.prefix, keyRingFromEnv);
const unscopedDevices = (d: Deps) => new DevicesRepo(d.kv, d.tenant.prefix, d.clock);

const alert = { title: "Overdue", body: "Send the agreement", data: { kind: "commitment_overdue", importance: "HIGH" } };

describe("PushTargetIndex", () => {
  it("round-trips, treats unreadable entries as missing, and deletes only its own claim", async () => {
    const deps = makeDeps();
    const a = (await deps.tenants.createCustomerTenant()).id;
    const b = (await deps.tenants.createCustomerTenant()).id;
    const index = new PushTargetIndex(deps.kv, "push");
    await index.put(EP, { tenantId: a, deviceId: "dev_a" });
    expect(await index.get(EP)).toEqual({ tenantId: a, deviceId: "dev_a" });
    // Keyed by hash: the endpoint (a capability URL) never appears in the key.
    expect(await deps.kv.get(pushKey(EP))).not.toBeNull();
    await expect(index.put(EP, { tenantId: "t_bad", deviceId: "dev_a" })).rejects.toThrow();
    await expect(index.get("")).rejects.toThrow();

    await index.delIfMatches(EP, { deviceId: "dev_a", tenantId: b }); // other tenant: kept
    await index.delIfMatches(EP, { deviceId: "dev_b", tenantId: a }); // other device: kept
    expect(await index.get(EP)).not.toBeNull();
    await index.delIfMatches(EP, { deviceId: "dev_a", tenantId: null }); // legacy scope: device id decides
    expect(await index.get(EP)).toBeNull();

    await deps.kv.set(pushKey(EP), "{nope");
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await index.get(EP)).toBeNull();
    expect(err).toHaveBeenCalled();
    await index.delIfMatches(EP, { deviceId: "dev_x", tenantId: a }); // unreadable entries route nothing: removed
    expect(await deps.kv.get(pushKey(EP))).toBeNull();
  });

  it("FCM entries live under their own key", async () => {
    const deps = makeDeps();
    const a = (await deps.tenants.createCustomerTenant()).id;
    await new PushTargetIndex(deps.kv, "fcm").put("tok", { tenantId: a, deviceId: "dev_a" });
    expect(await rawEntry(deps, fcmKey("tok"))).toEqual({ tenantId: a, deviceId: "dev_a" });
    expect(await deps.kv.get(pushKey("tok"))).toBeNull();
  });

  it("mayDeliverTo: unclaimed or self only", () => {
    expect(mayDeliverTo(null, "dev_a", "t_x")).toBe(true);
    const e = { tenantId: "t_aaaaaaaaaaaaaaaaaaaaaaaaaa", deviceId: "dev_a" };
    expect(mayDeliverTo(e, "dev_a", e.tenantId)).toBe(true);
    expect(mayDeliverTo(e, "dev_a", null)).toBe(true);
    expect(mayDeliverTo(e, "dev_b", e.tenantId)).toBe(false);
    expect(mayDeliverTo(e, "dev_a", "t_bbbbbbbbbbbbbbbbbbbbbbbbbb")).toBe(false);
  });

  it("tenantPrefixLookup resolves known tenants only", async () => {
    const deps = makeDeps();
    const { record } = await customer(deps);
    const lookup = tenantPrefixLookup(deps.tenants);
    expect(await lookup(record.id)).toBe(record.prefix);
    expect(await lookup("t_aaaaaaaaaaaaaaaaaaaaaaaaaa")).toBeNull();
    expect(await lookup("nope")).toBeNull();
  });
});

describe("Web Push across tenants (g:push)", () => {
  async function twoBrowsers() {
    const deps = makeDeps();
    setDeps(deps);
    const A = await customer(deps);
    const B = await customer(deps);
    const a = await A.cdeps.repos.devices.create("web");
    const b = await B.cdeps.repos.devices.create("web");
    return { deps, A, B, a, b };
  }

  it("registering an endpoint claims it; another account registering it takes it away", async () => {
    const { deps, A, B, a, b } = await twoBrowsers();
    await A.cdeps.webPushSubs.set(a.device.id, sub());
    expect(await rawEntry(deps, pushKey(EP))).toEqual({ tenantId: A.record.id, deviceId: a.device.id });

    await B.cdeps.webPushSubs.set(b.device.id, sub());
    expect(await rawEntry(deps, pushKey(EP))).toEqual({ tenantId: B.record.id, deviceId: b.device.id });
    expect(await A.cdeps.webPushSubs.get(a.device.id)).toBeNull();
    expect((await B.cdeps.webPushSubs.get(b.device.id))?.endpoint).toBe(EP);

    await deliverAlert(A.cdeps, alert);
    expect(deps.webPushFake.sent).toHaveLength(0);
    await deliverAlert(B.cdeps, alert);
    expect(deps.webPushFake.sent.map((s) => s.sub.endpoint)).toEqual([EP]);
  });

  it("refuses a send when releasing the old copy failed, and drops that copy", async () => {
    const { deps, A, B, a, b } = await twoBrowsers();
    await B.cdeps.webPushSubs.set(b.device.id, sub());
    // A's copy written without the global index (as if the release had failed).
    await unscopedSubs(A.cdeps).set(a.device.id, sub());
    expect(await A.cdeps.webPushSubs.mayDeliver(a.device.id, EP)).toBe(false);

    const res = await deliverWebPush(A.cdeps, alert);
    expect(res).toEqual({ sent: 0, attempted: 0 });
    expect(deps.webPushFake.sent).toHaveLength(0);
    expect(await A.cdeps.webPushSubs.get(a.device.id)).toBeNull();
    // B's claim is untouched.
    expect(await rawEntry(deps, pushKey(EP))).toEqual({ tenantId: B.record.id, deviceId: b.device.id });
  });

  it("a release that throws doesn't stop the new claim", async () => {
    const { deps, A, B, a, b } = await twoBrowsers();
    await A.cdeps.webPushSubs.set(a.device.id, sub());
    vi.spyOn(WebPushStore.prototype, "clearIfEndpoint").mockRejectedValueOnce(new Error("kv down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await B.cdeps.webPushSubs.set(b.device.id, sub());
    expect(warn).toHaveBeenCalled();
    expect(await rawEntry(deps, pushKey(EP))).toEqual({ tenantId: B.record.id, deviceId: b.device.id });
    // A still holds the stale copy, but delivery refuses it.
    expect(await A.cdeps.webPushSubs.get(a.device.id)).not.toBeNull();
    await deliverAlert(A.cdeps, alert);
    expect(deps.webPushFake.sent).toHaveLength(0);
  });

  it("subscriptions from before A2-iv (no entry) still get alerts", async () => {
    const { deps, A, a } = await twoBrowsers();
    await unscopedSubs(A.cdeps).set(a.device.id, sub());
    expect(await deps.kv.get(pushKey(EP))).toBeNull();
    await deliverAlert(A.cdeps, alert);
    expect(deps.webPushFake.sent).toHaveLength(1);
  });

  it("turning alerts off removes only this device's claim", async () => {
    const { deps, A, B, a, b } = await twoBrowsers();
    await unscopedSubs(A.cdeps).set(a.device.id, sub());
    await B.cdeps.webPushSubs.set(b.device.id, sub());
    await A.cdeps.webPushSubs.clear(a.device.id);
    expect(await rawEntry(deps, pushKey(EP))).toEqual({ tenantId: B.record.id, deviceId: b.device.id });
    await B.cdeps.webPushSubs.clear(b.device.id);
    expect(await deps.kv.get(pushKey(EP))).toBeNull();
  });

  it("a new endpoint on the same device drops the old claim", async () => {
    const { deps, A, a } = await twoBrowsers();
    await A.cdeps.webPushSubs.set(a.device.id, sub(EP));
    await A.cdeps.webPushSubs.set(a.device.id, sub(EP2));
    expect(await deps.kv.get(pushKey(EP))).toBeNull();
    expect(await rawEntry(deps, pushKey(EP2))).toEqual({ tenantId: A.record.id, deviceId: a.device.id });
  });

  it("a gone subscription loses its claim; a rotation through replace claims the new endpoint", async () => {
    const { deps, A, a } = await twoBrowsers();
    await A.cdeps.webPushSubs.set(a.device.id, sub(EP));
    expect(await A.cdeps.webPushSubs.clearIfEndpoint(a.device.id, EP, { tombstone: true })).toBe(true);
    expect(await deps.kv.get(pushKey(EP))).toBeNull();
    expect(await A.cdeps.webPushSubs.replace(a.device.id, EP, sub(EP2))).toBe(true);
    expect(await rawEntry(deps, pushKey(EP2))).toEqual({ tenantId: A.record.id, deviceId: a.device.id });
  });

  it("the legacy owner scope (no tenant id) releases the holder and deletes the entry instead of claiming", async () => {
    const { deps, A, a } = await twoBrowsers();
    await A.cdeps.webPushSubs.set(a.device.id, sub());
    const legacy = { ...deps, ...tenantDeps(deps, { id: null, prefix: "legacy" }) };
    const o = await legacy.repos.devices.create("web");
    await legacy.webPushSubs.set(o.device.id, sub());
    expect(await deps.kv.get(pushKey(EP))).toBeNull();
    expect(await A.cdeps.webPushSubs.get(a.device.id)).toBeNull();
    await deliverAlert(legacy, alert);
    expect(deps.webPushFake.sent).toHaveLength(1);
  });

  it("the owner tenant claims with its id, and a customer reusing the browser takes it from the owner", async () => {
    const test = makeDeps();
    // The real legacy owner scope (REDIS_PREFIX), as getDeps() builds it, with the fakes' senders.
    const deps: TestDeps = { ...test, ...tenantDeps(test, legacyOwnerScope()) };
    setDeps(deps);
    await deps.tenants.ensureOwnerTenant();
    const owner = await ownerTenantDeps(deps);
    expect(owner.tenant.id).toBeTruthy();
    const o = await owner.repos.devices.create("web");
    await owner.webPushSubs.set(o.device.id, sub());
    expect(await rawEntry(deps, pushKey(EP))).toEqual({ tenantId: owner.tenant.id, deviceId: o.device.id });

    const C = await customer(deps);
    const c = await C.cdeps.repos.devices.create("web");
    await C.cdeps.webPushSubs.set(c.device.id, sub());
    expect(await owner.webPushSubs.get(o.device.id)).toBeNull();
    // Cron alerts run on the legacy scope (getDeps(), no tenant id): still nothing for the owner here.
    await deliverAlert(deps, alert);
    expect(deps.webPushFake.sent).toHaveLength(0);
  });

  it("on the legacy scope a failed release keeps the holder's claim, so neither side gets the other's alerts", async () => {
    const { deps, A, a } = await twoBrowsers();
    await A.cdeps.webPushSubs.set(a.device.id, sub());
    const legacy = { ...deps, ...tenantDeps(deps, { id: null, prefix: "legacy" }) };
    const o = await legacy.repos.devices.create("web");
    vi.spyOn(WebPushStore.prototype, "clearIfEndpoint").mockRejectedValueOnce(new Error("kv down"));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await legacy.webPushSubs.set(o.device.id, sub());
    expect(await rawEntry(deps, pushKey(EP))).toEqual({ tenantId: A.record.id, deviceId: a.device.id });
    await deliverAlert(legacy, alert);
    expect(deps.webPushFake.sent).toHaveLength(0);
  });

  it("the owner's own browser and phone still get cron alerts on the legacy scope (no tenant id)", async () => {
    const test = makeDeps();
    const deps: TestDeps = { ...test, ...tenantDeps(test, legacyOwnerScope()) };
    setDeps(deps);
    await deps.tenants.ensureOwnerTenant();
    const owner = await ownerTenantDeps(deps);
    const o = await owner.repos.devices.create("web");
    await owner.webPushSubs.set(o.device.id, sub());
    const p = await owner.repos.devices.create("phone");
    await owner.repos.devices.setFcmToken(p.device.id, "fcm-owner", "phone");
    expect(await rawEntry(deps, fcmKey("fcm-owner"))).toEqual({ tenantId: owner.tenant.id, deviceId: p.device.id });
    expect(deps.tenant.id).toBeNull();
    await deliverAlert(deps, alert);
    expect(deps.webPushFake.sent.map((s) => s.sub.endpoint)).toEqual([EP]);
    expect(deps.pushFake.sent.map((s) => s.tokens)).toEqual([["fcm-owner"]]);
    const phone = (await deps.repos.devices.get(p.device.id))!;
    expect(await nudgeCommandTarget(deps, phone, "cmd_1")).toBe("sent");
  });

  it("POST /api/devices/register as a customer browser takes the endpoint from another account; DELETE keeps the other claim", async () => {
    const { deps, A, B, a, b } = await twoBrowsers();
    const post = (token: string) => register(req("POST", "/api/devices/register", { token, body: { transport: "webpush", subscription: sub() } }), params({}));
    expect((await post(a.token)).status).toBe(200);
    expect((await post(b.token)).status).toBe(200);
    expect(await A.cdeps.webPushSubs.get(a.device.id)).toBeNull();
    expect(await rawEntry(deps, pushKey(EP))).toEqual({ tenantId: B.record.id, deviceId: b.device.id });
    expect((await unregister(req("DELETE", "/api/devices/register", { token: a.token }), params({}))).status).toBe(200);
    expect(await rawEntry(deps, pushKey(EP))).toEqual({ tenantId: B.record.id, deviceId: b.device.id });
  });
});

describe("FCM across tenants (g:fcm)", () => {
  async function twoPhones() {
    const deps = makeDeps();
    setDeps(deps);
    const A = await customer(deps);
    const B = await customer(deps);
    const a = await A.cdeps.repos.devices.create("phone");
    const b = await B.cdeps.repos.devices.create("phone");
    return { deps, A, B, a, b };
  }

  it("registering a token claims it; another account registering it takes it away", async () => {
    const { deps, A, B, a, b } = await twoPhones();
    await A.cdeps.repos.devices.setFcmToken(a.device.id, "fcm-shared", "phone");
    expect(await rawEntry(deps, fcmKey("fcm-shared"))).toEqual({ tenantId: A.record.id, deviceId: a.device.id });
    await B.cdeps.repos.devices.setFcmToken(b.device.id, "fcm-shared", "phone");
    expect(await rawEntry(deps, fcmKey("fcm-shared"))).toEqual({ tenantId: B.record.id, deviceId: b.device.id });
    expect((await A.cdeps.repos.devices.get(a.device.id))?.fcmToken).toBeUndefined();

    await deliverAlert(A.cdeps, alert);
    expect(deps.pushFake.sent).toHaveLength(0);
    await deliverAlert(B.cdeps, alert);
    expect(deps.pushFake.sent.map((s) => s.tokens)).toEqual([["fcm-shared"]]);
  });

  it("refuses alerts and nudges on a token another account claimed when the release failed", async () => {
    const { deps, A, B, a, b } = await twoPhones();
    await B.cdeps.repos.devices.setFcmToken(b.device.id, "fcm-shared", "phone");
    await unscopedDevices(A.cdeps).setFcmToken(a.device.id, "fcm-shared", "phone");
    const stale = (await A.cdeps.repos.devices.get(a.device.id))!;
    expect(stale.fcmToken).toBe("fcm-shared");

    expect(await nudgeCommandTarget(A.cdeps, stale, "cmd_1")).toBe("no_token");
    expect(deps.pushFake.dataSent).toHaveLength(0);
    expect((await A.cdeps.repos.devices.get(a.device.id))?.fcmToken).toBeUndefined();

    await unscopedDevices(A.cdeps).setFcmToken(a.device.id, "fcm-shared", "phone");
    expect(await A.cdeps.repos.devices.pushTokens()).toEqual([]);
    expect((await A.cdeps.repos.devices.get(a.device.id))?.fcmToken).toBeUndefined();
    expect(await rawEntry(deps, fcmKey("fcm-shared"))).toEqual({ tenantId: B.record.id, deviceId: b.device.id });
  });

  it("nudges still reach the device that owns the token", async () => {
    const { deps, B, b } = await twoPhones();
    await B.cdeps.repos.devices.setFcmToken(b.device.id, "fcm-b", "phone");
    const dev = (await B.cdeps.repos.devices.get(b.device.id))!;
    expect(await nudgeCommandTarget(B.cdeps, dev, "cmd_1")).toBe("sent");
    expect(deps.pushFake.dataSent.map((s) => s.tokens)).toEqual([["fcm-b"]]);
  });

  it("tokens from before A2-iv (no entry) still get alerts", async () => {
    const { deps, A, a } = await twoPhones();
    await unscopedDevices(A.cdeps).setFcmToken(a.device.id, "fcm-old", "phone");
    expect(await A.cdeps.repos.devices.pushTokens()).toEqual(["fcm-old"]);
    expect(await deps.kv.get(fcmKey("fcm-old"))).toBeNull();
  });

  it("a new token drops the old claim; invalid tokens and revoke drop only this device's claim", async () => {
    const { deps, A, B, a, b } = await twoPhones();
    const repo = A.cdeps.repos.devices;
    await repo.setFcmToken(a.device.id, "fcm-1", "phone");
    await repo.setFcmToken(a.device.id, "fcm-2", "phone");
    expect(await deps.kv.get(fcmKey("fcm-1"))).toBeNull();
    expect(await rawEntry(deps, fcmKey("fcm-2"))).toEqual({ tenantId: A.record.id, deviceId: a.device.id });

    await repo.clearFcmToken("fcm-2");
    expect(await deps.kv.get(fcmKey("fcm-2"))).toBeNull();

    // A stale copy in A clearing an invalid token must not drop B's claim.
    await B.cdeps.repos.devices.setFcmToken(b.device.id, "fcm-3", "phone");
    await unscopedDevices(A.cdeps).setFcmToken(a.device.id, "fcm-3", "phone");
    await repo.clearFcmToken("fcm-3");
    expect(await rawEntry(deps, fcmKey("fcm-3"))).toEqual({ tenantId: B.record.id, deviceId: b.device.id });

    await B.cdeps.repos.devices.revoke(b.device.id);
    expect(await deps.kv.get(fcmKey("fcm-3"))).toBeNull();
  });

  it("a failing claim check skips only that token", async () => {
    const { deps, A, a } = await twoPhones();
    const a2 = await A.cdeps.repos.devices.create("watch");
    await A.cdeps.repos.devices.setFcmToken(a.device.id, "fcm-a", "phone");
    await A.cdeps.repos.devices.setFcmToken(a2.device.id, "fcm-a2", "watch");
    const get = deps.kv.get.bind(deps.kv);
    vi.spyOn(deps.kv, "get").mockImplementation(async (k: string) => {
      if (k === fcmKey("fcm-a")) throw new Error("kv blip");
      return get(k);
    });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await A.cdeps.repos.devices.pushTokens()).toEqual(["fcm-a2"]);
  });

  it("POST /api/devices/register (FCM) as a customer phone takes the token from another account", async () => {
    const { deps, A, B, a, b } = await twoPhones();
    const post = (token: string) => register(req("POST", "/api/devices/register", { token, body: { fcmToken: "fcm-route", device: "phone" } }), params({}));
    expect((await post(a.token)).status).toBe(200);
    expect((await post(b.token)).status).toBe(200);
    expect((await A.cdeps.repos.devices.get(a.device.id))?.fcmToken).toBeUndefined();
    expect(await rawEntry(deps, fcmKey("fcm-route"))).toEqual({ tenantId: B.record.id, deviceId: b.device.id });
  });
});
