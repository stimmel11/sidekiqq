import vm from "node:vm";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDeps } from "@/lib/deps";
import { sha256 } from "@/lib/crypto";
import { POST as register, DELETE as unregister } from "@/app/api/devices/register/route";
import { deliverAlert } from "@/lib/push/alerts";
import { GONE_TTL_SECONDS, WebPushStore } from "@/lib/push/webpush-store";
import { RegisterDeviceSchema, type WebPushSubscription } from "@/lib/models";
import { renderServiceWorker } from "@/lib/pwa/sw";
import { makeDeps, MemoryKV, pairDevice, params, req, type TestDeps } from "./fakes";
import { sessionFetch } from "./session-fetch";

/**
 * Web app slice 3b-ii-b (docs/WEBAPP.md §5): the service worker's `pushsubscriptionchange`
 * re-registers a rotated subscription with `replaces: <old endpoint>`, and the brain only accepts it
 * for a browser whose device still holds that endpoint (or whose old endpoint the push service just
 * reported gone). A rotation never turns alerts on by itself.
 */

const P256DH = Buffer.concat([Buffer.from([4]), randomBytes(64)]).toString("base64url");
const AUTH = randomBytes(16).toString("base64url");
const OLD_EP = "https://updates.push.services.mozilla.com/wpush/v2/old-endpoint";
const NEW_EP = "https://updates.push.services.mozilla.com/wpush/v2/new-endpoint";
const OTHER_EP = "https://fcm.googleapis.com/fcm/send/other:APA91b";
const SESSION_SECRET = "test-session-secret-0123456789abcdef";

const sub = (endpoint: string): WebPushSubscription => ({ endpoint, keys: { p256dh: P256DH, auth: AUTH } });

function post(token: string, body: unknown) {
  return register(req("POST", "/api/devices/register", { token, body }), params({}));
}
const rotate = (token: string, from: string, to = NEW_EP) => post(token, { transport: "webpush", subscription: sub(to), replaces: from });

afterEach(() => {
  setDeps(null);
  vi.restoreAllMocks();
});

describe("register body: replaces", () => {
  it("is optional and kept when present", () => {
    expect(RegisterDeviceSchema.parse({ transport: "webpush", subscription: sub(NEW_EP), replaces: OLD_EP })).toEqual({
      transport: "webpush",
      subscription: sub(NEW_EP),
      replaces: OLD_EP,
    });
    expect(RegisterDeviceSchema.parse({ transport: "webpush", subscription: sub(NEW_EP) })).not.toHaveProperty("replaces");
  });

  it("refuses an empty or oversized replaces, and FCM bodies ignore it", () => {
    expect(RegisterDeviceSchema.safeParse({ transport: "webpush", subscription: sub(NEW_EP), replaces: "" }).success).toBe(false);
    expect(RegisterDeviceSchema.safeParse({ transport: "webpush", subscription: sub(NEW_EP), replaces: "x".repeat(5000) }).success).toBe(false);
    expect(RegisterDeviceSchema.parse({ fcmToken: "t", device: "phone", replaces: OLD_EP })).toEqual({ transport: "fcm", fcmToken: "t", device: "phone" });
  });
});

describe("POST /api/devices/register with replaces", () => {
  it("swaps in the new subscription when this device holds the old endpoint", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { token, device } = await pairDevice(deps, "web");
    await deps.webPushSubs.set(device.id, sub(OLD_EP));
    const res = await rotate(token, OLD_EP);
    expect(res.status).toBe(200);
    expect(await deps.webPushSubs.get(device.id)).toEqual(sub(NEW_EP));
    expect(await deps.kv.get(`t:webpush:ep:${sha256(OLD_EP)}`)).toBeNull();
    expect(await deps.kv.get(`t:webpush:ep:${sha256(NEW_EP)}`)).toBe(device.id);
    await deliverAlert(deps, { title: "t", body: "b", data: { kind: "email" } });
    expect(deps.webPushFake.sent.map((s) => s.sub.endpoint)).toEqual([NEW_EP]);
  });

  it("409 not_subscribed when alerts were never on (or turned off): nothing stored", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { token, device } = await pairDevice(deps, "web");
    const r1 = await rotate(token, OLD_EP);
    expect(r1.status).toBe(409);
    expect(await r1.json()).toMatchObject({ code: "not_subscribed" });
    expect(await deps.webPushSubs.get(device.id)).toBeNull();

    // On, then the owner turns it off: a later rotation can't turn it back on.
    await deps.webPushSubs.set(device.id, sub(OLD_EP));
    expect((await unregister(req("DELETE", "/api/devices/register", { token }), params({}))).status).toBe(200);
    expect((await rotate(token, OLD_EP)).status).toBe(409);
    expect(await deps.webPushSubs.get(device.id)).toBeNull();
    expect(await deps.kv.get(`t:webpush:ep:${sha256(NEW_EP)}`)).toBeNull();
  });

  it("409 when this device holds a different endpoint (a newer tap wins)", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { token, device } = await pairDevice(deps, "web");
    await deps.webPushSubs.set(device.id, sub(OTHER_EP));
    expect((await rotate(token, OLD_EP)).status).toBe(409);
    expect(await deps.webPushSubs.get(device.id)).toEqual(sub(OTHER_EP));
  });

  it("can't claim another device's endpoint: replaces is checked against the caller's own device", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const a = await pairDevice(deps, "web");
    const b = await pairDevice(deps, "web");
    await deps.webPushSubs.set(a.device.id, sub(OLD_EP));
    expect((await rotate(b.token, OLD_EP)).status).toBe(409);
    expect(await deps.webPushSubs.get(a.device.id)).toEqual(sub(OLD_EP));
    expect(await deps.webPushSubs.get(b.device.id)).toBeNull();
  });

  it("accepts the rotation after a send found the old endpoint gone (404/410)", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { token, device } = await pairDevice(deps, "web");
    await deps.webPushSubs.set(device.id, sub(OLD_EP));
    deps.webPushFake.outcomes.set(OLD_EP, { status: "gone", code: 410 });
    await deliverAlert(deps, { title: "t", body: "b", data: { kind: "email" } });
    expect(await deps.webPushSubs.get(device.id)).toBeNull();
    // Some other endpoint can't ride on the tombstone.
    expect((await rotate(token, OTHER_EP)).status).toBe(409);
    expect((await rotate(token, OLD_EP)).status).toBe(200);
    expect(await deps.webPushSubs.get(device.id)).toEqual(sub(NEW_EP));
    // The tombstone is used up: replaying the same rotation is checked against NEW_EP now.
    expect(await deps.kv.get(`t:webpush:gone:${device.id}`)).toBeNull();
  });

  it("a blocked endpoint (off the allowlist at send time) leaves no way back in", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { token, device } = await pairDevice(deps, "web");
    await deps.webPushSubs.set(device.id, sub(OLD_EP));
    deps.webPushFake.outcomes.set(OLD_EP, { status: "blocked" } as never);
    await deliverAlert(deps, { title: "t", body: "b", data: { kind: "email" } });
    expect(await deps.webPushSubs.get(device.id)).toBeNull();
    expect((await rotate(token, OLD_EP)).status).toBe(409);
  });

  it("a replayed rotation is a 200 refresh, not a 409", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { token, device } = await pairDevice(deps, "web");
    await deps.webPushSubs.set(device.id, sub(OLD_EP));
    expect((await rotate(token, OLD_EP)).status).toBe(200);
    expect((await rotate(token, OLD_EP)).status).toBe(200);
    expect(await deps.webPushSubs.get(device.id)).toEqual(sub(NEW_EP));
  });

  it("only web devices, and only with VAPID on", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const phone = await pairDevice(deps, "phone");
    const r1 = await rotate(phone.token, OLD_EP);
    expect(r1.status).toBe(400);
    expect(await r1.json()).toMatchObject({ code: "transport_not_allowed" });

    const web = await pairDevice(deps, "web");
    await deps.webPushSubs.set(web.device.id, sub(OLD_EP));
    deps.webPushFake.enabled = false;
    expect((await rotate(web.token, OLD_EP)).status).toBe(503);
    expect(await deps.webPushSubs.get(web.device.id)).toEqual(sub(OLD_EP));
  });

  it("400 for a new endpoint off the allowlist, even with a valid replaces", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { token, device } = await pairDevice(deps, "web");
    await deps.webPushSubs.set(device.id, sub(OLD_EP));
    expect((await rotate(token, OLD_EP, "https://169.254.169.254/latest")).status).toBe(400);
    expect(await deps.webPushSubs.get(device.id)).toEqual(sub(OLD_EP));
  });
});

describe("WebPushStore gone tombstone", () => {
  function store() {
    const kv = new MemoryKV();
    const key = randomBytes(32);
    return { kv, s: new WebPushStore(kv, "t", () => ({ current: key })) };
  }

  it("clearIfEndpoint({ tombstone }) leaves a 7-day tombstone of just the endpoint hash", async () => {
    const { kv, s } = store();
    const setSpy = vi.spyOn(kv, "set");
    await s.set("dev_1", sub(OLD_EP));
    expect(await s.clearIfEndpoint("dev_1", OLD_EP, { tombstone: true })).toBe(true);
    expect(await kv.get("t:webpush:gone:dev_1")).toBe(sha256(OLD_EP));
    expect(setSpy).toHaveBeenCalledWith("t:webpush:gone:dev_1", sha256(OLD_EP), { exSeconds: GONE_TTL_SECONDS });
  });

  it("a manual clear (turn off, sign-out, revoke) and a new registration drop the tombstone", async () => {
    const { kv, s } = store();
    await s.set("dev_1", sub(OLD_EP));
    await s.clearIfEndpoint("dev_1", OLD_EP, { tombstone: true });
    await s.clear("dev_1");
    expect(await kv.get("t:webpush:gone:dev_1")).toBeNull();
    expect(await s.replace("dev_1", OLD_EP, sub(NEW_EP))).toBe(false);

    await s.set("dev_1", sub(OLD_EP));
    await s.clearIfEndpoint("dev_1", OLD_EP, { tombstone: true });
    await s.set("dev_1", sub(OTHER_EP));
    expect(await kv.get("t:webpush:gone:dev_1")).toBeNull();
  });

  it("no tombstone without the flag (blocked endpoints)", async () => {
    const { kv, s } = store();
    await s.set("dev_1", sub(OLD_EP));
    expect(await s.clearIfEndpoint("dev_1", OLD_EP)).toBe(true);
    expect(await kv.get("t:webpush:gone:dev_1")).toBeNull();
  });

  it("replace loses to a turn-off that lands between its read and its write", async () => {
    const { kv, s } = store();
    await s.set("dev_1", sub(OLD_EP));
    const realGet = kv.get.bind(kv);
    let reads = 0;
    vi.spyOn(kv, "get").mockImplementation(async (k: string) => {
      if (k === "t:webpush:dev:dev_1" && ++reads === 2) await s.clear("dev_1");
      return realGet(k);
    });
    expect(await s.replace("dev_1", OLD_EP, sub(NEW_EP))).toBe(false);
    vi.restoreAllMocks();
    expect(await s.get("dev_1")).toBeNull();
  });

  it("a send's clear loses to a rotation that lands between its read and its delete", async () => {
    const { kv, s } = store();
    await s.set("dev_1", sub(OLD_EP));
    const realGet = kv.get.bind(kv);
    let reads = 0;
    vi.spyOn(kv, "get").mockImplementation(async (k: string) => {
      if (k === "t:webpush:dev:dev_1" && ++reads === 2) {
        vi.restoreAllMocks();
        await s.replace("dev_1", OLD_EP, sub(NEW_EP));
      }
      return realGet(k);
    });
    expect(await s.clearIfEndpoint("dev_1", OLD_EP, { tombstone: true })).toBe(false);
    expect(await s.get("dev_1")).toEqual(sub(NEW_EP));
    expect(await kv.get("t:webpush:gone:dev_1")).toBeNull();
  });

  it("replace is idempotent once the device holds the new endpoint", async () => {
    const { s } = store();
    await s.set("dev_1", sub(NEW_EP));
    expect(await s.replace("dev_1", OLD_EP, sub(NEW_EP))).toBe(true);
    expect(await s.get("dev_1")).toEqual(sub(NEW_EP));
  });

  it("a mismatched clearIfEndpoint leaves no tombstone", async () => {
    const { kv, s } = store();
    await s.set("dev_1", sub(NEW_EP));
    expect(await s.clearIfEndpoint("dev_1", OLD_EP, { tombstone: true })).toBe(false);
    expect(await kv.get("t:webpush:gone:dev_1")).toBeNull();
  });
});

// ---- Service worker handler ------------------------------------------------------------------

const ORIGIN = "http://localhost:3000";

type FetchFn = (path: string, init: RequestInit) => Promise<Response>;

class WorkerSub {
  unsubscribed = false;
  constructor(
    readonly endpoint: string,
    readonly options: { applicationServerKey: ArrayBuffer | null } | undefined,
  ) {}
  toJSON() {
    return { endpoint: this.endpoint, expirationTime: null, keys: { p256dh: P256DH, auth: AUTH } };
  }
  async unsubscribe() {
    this.unsubscribed = true;
    return true;
  }
}

function loadRotationWorker(fetchFn: FetchFn, opts: { subscribe?: (o: any) => Promise<WorkerSub>; existing?: WorkerSub | null } = {}) {
  const listeners: Record<string, ((e: any) => void)[]> = {};
  const subscribeCalls: any[] = [];
  const fetches: { path: string; init: RequestInit }[] = [];
  const self = {
    location: new URL(ORIGIN + "/service-worker"),
    addEventListener: (type: string, fn: (e: any) => void) => (listeners[type] ??= []).push(fn),
    skipWaiting: async () => undefined,
    registration: {
      showNotification: async () => undefined,
      pushManager: {
        getSubscription: async () => opts.existing ?? null,
        subscribe: async (o: any) => {
          subscribeCalls.push(o);
          if (!opts.subscribe) throw new Error("no subscribe");
          return opts.subscribe(o);
        },
      },
    },
    clients: { claim: async () => undefined },
  };
  const recordingFetch = async (path: string, init: RequestInit) => {
    fetches.push({ path, init });
    return fetchFn(path, init);
  };
  const ctx = vm.createContext({ self, caches: {}, fetch: recordingFetch, URL, Promise, console, Object, JSON });
  vm.runInContext(renderServiceWorker("test"), ctx, { filename: "service-worker.js" });
  async function change(ev: { oldSubscription?: WorkerSub | null; newSubscription?: WorkerSub | null }) {
    let p: Promise<unknown> = Promise.resolve();
    for (const fn of listeners.pushsubscriptionchange ?? []) fn({ ...ev, waitUntil: (x: Promise<unknown>) => (p = x) });
    await p;
  }
  return { change, subscribeCalls, fetches };
}

const KEY_BUF = new Uint8Array([4, ...randomBytes(64)]).buffer;
const status = (n: number) => async () => new Response(JSON.stringify({ error: "x" }), { status: n });

describe("service worker: pushsubscriptionchange", () => {
  it("posts the browser's new subscription with replaces = old endpoint, as the session", async () => {
    const w = loadRotationWorker(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await w.change({ oldSubscription: new WorkerSub(OLD_EP, { applicationServerKey: KEY_BUF }), newSubscription: new WorkerSub(NEW_EP, undefined) });
    expect(w.subscribeCalls).toEqual([]);
    expect(w.fetches).toHaveLength(1);
    const { path, init } = w.fetches[0]!;
    expect(path).toBe("/api/devices/register");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    expect(init.redirect).toBe("error");
    expect(JSON.parse(init.body as string)).toEqual({ transport: "webpush", subscription: sub(NEW_EP), replaces: OLD_EP });
  });

  it("subscribes again with the old key when the browser gives no new subscription", async () => {
    const made = new WorkerSub(NEW_EP, { applicationServerKey: KEY_BUF });
    const w = loadRotationWorker(async () => new Response("{}", { status: 200 }), { subscribe: async () => made });
    await w.change({ oldSubscription: new WorkerSub(OLD_EP, { applicationServerKey: KEY_BUF }), newSubscription: null });
    expect(w.subscribeCalls).toHaveLength(1);
    expect(w.subscribeCalls[0].userVisibleOnly).toBe(true);
    expect(w.subscribeCalls[0].applicationServerKey).toBe(KEY_BUF);
    expect(JSON.parse(w.fetches[0]!.init.body as string).replaces).toBe(OLD_EP);
    expect(made.unsubscribed).toBe(false);
  });

  it("uses a subscription the page already made instead of subscribing, and never undoes it", async () => {
    const pageMade = new WorkerSub(OTHER_EP, { applicationServerKey: KEY_BUF });
    const w = loadRotationWorker(status(409), { existing: pageMade, subscribe: async () => pageMade });
    await w.change({ oldSubscription: new WorkerSub(OLD_EP, { applicationServerKey: KEY_BUF }), newSubscription: null });
    expect(w.subscribeCalls).toEqual([]);
    expect(JSON.parse(w.fetches[0]!.init.body as string).subscription.endpoint).toBe(OTHER_EP);
    expect(pageMade.unsubscribed).toBe(false);
  });

  it("does nothing without an old subscription, or without its key", async () => {
    const w = loadRotationWorker(async () => new Response("{}", { status: 200 }), { subscribe: async () => new WorkerSub(NEW_EP, undefined) });
    await w.change({ oldSubscription: null, newSubscription: new WorkerSub(NEW_EP, undefined) });
    await w.change({});
    await w.change({ oldSubscription: new WorkerSub(OLD_EP, undefined), newSubscription: null });
    expect(w.fetches).toEqual([]);
    expect(w.subscribeCalls).toEqual([]);
  });

  it("undoes a subscription it made when the brain refuses it (409/401/400)", async () => {
    for (const code of [409, 401, 400, 403]) {
      const made = new WorkerSub(NEW_EP, { applicationServerKey: KEY_BUF });
      const w = loadRotationWorker(status(code), { subscribe: async () => made });
      await w.change({ oldSubscription: new WorkerSub(OLD_EP, { applicationServerKey: KEY_BUF }) });
      expect(made.unsubscribed, String(code)).toBe(true);
    }
  });

  it("keeps it on network errors, 5xx and 429, and never unsubscribes the browser's own or the old one", async () => {
    for (const fetchFn of [status(500), status(503), status(429), async () => Promise.reject(new TypeError("offline"))] as FetchFn[]) {
      const made = new WorkerSub(NEW_EP, { applicationServerKey: KEY_BUF });
      const w = loadRotationWorker(fetchFn, { subscribe: async () => made });
      await w.change({ oldSubscription: new WorkerSub(OLD_EP, { applicationServerKey: KEY_BUF }) });
      expect(made.unsubscribed).toBe(false);
    }
    // Browser-made new subscription: not ours to undo.
    const given = new WorkerSub(NEW_EP, undefined);
    await loadRotationWorker(status(409)).change({ oldSubscription: new WorkerSub(OLD_EP, undefined), newSubscription: given });
    expect(given.unsubscribed).toBe(false);
    // subscribe() handed back the old (still valid) subscription: a refresh, never undone.
    const same = new WorkerSub(OLD_EP, { applicationServerKey: KEY_BUF });
    await loadRotationWorker(status(409), { subscribe: async () => same }).change({ oldSubscription: new WorkerSub(OLD_EP, { applicationServerKey: KEY_BUF }) });
    expect(same.unsubscribed).toBe(false);
  });

  it("drops a non-https or keyless subscription without posting", async () => {
    const bad = new WorkerSub("http://evil.example/x", { applicationServerKey: KEY_BUF });
    const w = loadRotationWorker(async () => new Response("{}", { status: 200 }), { subscribe: async () => bad });
    await w.change({ oldSubscription: new WorkerSub(OLD_EP, { applicationServerKey: KEY_BUF }) });
    expect(w.fetches).toEqual([]);
    expect(bad.unsubscribed).toBe(true);
  });

  describe("end to end through the middleware and route as the signed-in session", () => {
    let deps: TestDeps;
    beforeEach(() => {
      process.env.SESSION_SECRET = SESSION_SECRET;
      process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
      deps = makeDeps();
      setDeps(deps);
    });
    afterEach(() => {
      delete process.env.SESSION_SECRET;
      delete process.env.TOKEN_ENCRYPTION_KEY;
    });

    async function sessionWebDevice() {
      return (await deps.repos.devices.list()).find((d) => d.kind === "web" && !d.revoked) ?? null;
    }

    it("rotates the browser's subscription on its own web device; refused before alerts were turned on", async () => {
      const sf = await sessionFetch();
      // Alerts not on yet: the worker's rotation is refused and its subscription undone.
      const made = new WorkerSub(NEW_EP, { applicationServerKey: KEY_BUF });
      await loadRotationWorker(sf, { subscribe: async () => made }).change({ oldSubscription: new WorkerSub(OLD_EP, { applicationServerKey: KEY_BUF }) });
      expect(made.unsubscribed).toBe(true);
      const dev = await sessionWebDevice();
      expect(dev).not.toBeNull();
      expect(await deps.webPushSubs.get(dev!.id)).toBeNull();

      // The tap turned alerts on with OLD_EP; now the rotation goes through.
      const on = await sf("/api/devices/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transport: "webpush", subscription: sub(OLD_EP) }),
      });
      expect(on.status).toBe(200);
      const made2 = new WorkerSub(NEW_EP, { applicationServerKey: KEY_BUF });
      await loadRotationWorker(sf, { subscribe: async () => made2 }).change({ oldSubscription: new WorkerSub(OLD_EP, { applicationServerKey: KEY_BUF }) });
      expect(made2.unsubscribed).toBe(false);
      expect(await deps.webPushSubs.get(dev!.id)).toEqual(sub(NEW_EP));

      // The owner turns alerts off; a later rotation can't turn them back on.
      expect((await sf("/api/devices/register", { method: "DELETE" })).status).toBe(200);
      const made3 = new WorkerSub(OTHER_EP, { applicationServerKey: KEY_BUF });
      await loadRotationWorker(sf, { subscribe: async () => made3 }).change({ oldSubscription: new WorkerSub(NEW_EP, { applicationServerKey: KEY_BUF }) });
      expect(made3.unsubscribed).toBe(true);
      expect(await deps.webPushSubs.get(dev!.id)).toBeNull();
    });
  });
});
