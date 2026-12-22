import { randomBytes } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setDeps } from "@/lib/deps";
import { SESSION_COOKIE } from "@/lib/dashboard/session";
import { sessionCookie, signedOnly, signSession } from "./session-helpers";
import { endWebSession } from "@/lib/dashboard/web-device";
import { middleware } from "@/middleware";
import { DELETE as unregister, POST as register } from "@/app/api/devices/register/route";
import {
  alertsSupport,
  ALERTS_SESSION_EXPIRED,
  browserSubscribed,
  isAppleMobile,
  REGISTER_PATH,
  subscriptionBody,
  turnOffAlerts,
  turnOnAlerts,
  vapidKeyBytes,
  type AlertsDeps,
  type AlertsEnv,
  type FetchLike,
  type PushManagerLike,
  type PushSubscriptionLike,
} from "@/lib/push/browser";
import { makeDeps, pairDevice, params, req, type TestDeps } from "./fakes";
import { sessionFetch } from "./session-fetch";

/**
 * Web app slice 3b-i (docs/WEBAPP.md §5): "Turn on alerts" from the dashboard session.
 * `POST`/`DELETE /api/devices/register` accept the session (withPrincipal) as this browser's own
 * `web` device, and `lib/push/browser.ts` subscribes only when called from the tap.
 */

const SESSION_SECRET = "test-session-secret-0123456789abcdef";
const KEY = randomBytes(32);
const SAME = { origin: "http://localhost:3000", "sec-fetch-site": "same-origin" };
const FCM_EP = "https://fcm.googleapis.com/fcm/send/abc123:APA91bXYZ";
const P256DH = Buffer.concat([Buffer.from([4]), randomBytes(64)]).toString("base64url");
const AUTH = randomBytes(16).toString("base64url");
const VAPID = Buffer.concat([Buffer.from([4]), randomBytes(64)]).toString("base64url");
const OTHER_VAPID = Buffer.concat([Buffer.from([4]), randomBytes(64)]).toString("base64url");

beforeEach(() => {
  process.env.SESSION_SECRET = SESSION_SECRET;
  process.env.TOKEN_ENCRYPTION_KEY = KEY.toString("base64");
});
afterEach(() => {
  setDeps(null);
  delete process.env.SESSION_SECRET;
  delete process.env.TOKEN_ENCRYPTION_KEY;
});

async function cookie(): Promise<string> {
  return sessionCookie(SESSION_SECRET);
}

function webDevices(deps: TestDeps) {
  return deps.repos.devices.list().then((ds) => ds.filter((d) => d.kind === "web" && !d.revoked));
}

const body = (endpoint = FCM_EP) => ({ transport: "webpush", subscription: { endpoint, keys: { p256dh: P256DH, auth: AUTH } } });

// ---- browser fakes ----

class FakeSub implements PushSubscriptionLike {
  unsubscribed = false;
  constructor(
    readonly endpoint: string,
    private readonly key: Uint8Array | null,
    private readonly mgr: FakePushManager,
  ) {}
  get options() {
    return { applicationServerKey: this.key ? (this.key.slice().buffer as ArrayBuffer) : null };
  }
  toJSON() {
    return { endpoint: this.endpoint, keys: { p256dh: P256DH, auth: AUTH } };
  }
  async unsubscribe() {
    this.unsubscribed = true;
    if (this.mgr.current === this) this.mgr.current = null;
    return true;
  }
}

class FakePushManager implements PushManagerLike {
  current: FakeSub | null = null;
  subscribeCalls: Uint8Array[] = [];
  endpoint = FCM_EP;
  failSubscribe = false;
  async getSubscription() {
    return this.current;
  }
  async subscribe(opts: { userVisibleOnly: true; applicationServerKey: Uint8Array }) {
    expect(opts.userVisibleOnly).toBe(true);
    this.subscribeCalls.push(opts.applicationServerKey);
    if (this.failSubscribe) throw new Error("AbortError");
    this.current = new FakeSub(this.endpoint, opts.applicationServerKey, this);
    return this.current;
  }
}

function browserDeps(fetchFn: FetchLike, pm: FakePushManager | null, permission: NotificationPermission = "granted") {
  const asked: number[] = [];
  const deps: AlertsDeps = {
    fetch: fetchFn,
    requestPermission: async () => {
      asked.push(1);
      return permission;
    },
    pushManager: async () => pm,
  };
  return { deps, asked };
}

function fixedFetch(status: number, json: unknown = { ok: true }) {
  const calls: { path: string; init: RequestInit }[] = [];
  const fn: FetchLike = async (path, init) => {
    calls.push({ path, init });
    return new Response(JSON.stringify(json), { status, headers: { "content-type": "application/json" } });
  };
  return Object.assign(fn, { calls });
}

// ---- routes ----

describe("middleware: the session cookie reaches /api/devices/register only", () => {
  it("lets a cookie-only request through to register (and pair-code), nothing nearby", async () => {
    const c = `${SESSION_COOKIE}=${await signedOnly(SESSION_SECRET)}`;
    const pass = async (path: string, method = "POST") => (await middleware(new NextRequest(new URL(path, "http://localhost:3000"), { method, headers: { cookie: c } }))).headers.has("x-middleware-next");
    expect(await pass("/api/devices/register")).toBe(true);
    expect(await pass("/api/devices/register", "DELETE")).toBe(true);
    // The session mints pairing codes since accounts A3 (test/session-pair-code.test.ts); redeeming takes no cookie.
    expect(await pass("/api/devices/pair-code")).toBe(true);
    expect(await pass("/api/devices/register/x")).toBe(false);
  });
});

describe("POST /api/devices/register as the dashboard session", () => {
  it("stores the subscription on this browser's own web device", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const fetchFn = await sessionFetch();
    const res = await fetchFn(REGISTER_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body()) });
    expect(res.status).toBe(200);
    const [web] = await webDevices(deps);
    expect(web).toBeDefined();
    expect((await deps.webPushSubs.get(web!.id))?.endpoint).toBe(FCM_EP);
  });

  it("refuses cross-site and missing-origin posts (nothing stored)", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const c = await cookie();
    for (const h of [{}, { "sec-fetch-site": "cross-site" }, { origin: "https://evil.example" }] as Record<string, string>[]) {
      const res = await register(req("POST", REGISTER_PATH, { headers: { cookie: c, ...h }, body: body() }), params({}));
      expect(res.status).toBe(403);
    }
    for (const d of await webDevices(deps)) expect(await deps.webPushSubs.get(d.id)).toBeNull();
  });

  it("a session can't register an FCM token (browsers are web devices)", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const res = await register(req("POST", REGISTER_PATH, { headers: { cookie: await cookie(), ...SAME }, body: { fcmToken: "fcm-x", device: "phone" } }), params({}));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("transport_not_allowed");
    expect(await deps.repos.devices.pushTokens()).toEqual([]);
  });

  it("503 webpush_disabled when VAPID isn't configured", async () => {
    const deps = makeDeps();
    deps.webPushFake.enabled = false;
    setDeps(deps);
    const res = await register(req("POST", REGISTER_PATH, { headers: { cookie: await cookie(), ...SAME }, body: body() }), params({}));
    expect(res.status).toBe(503);
  });

  it("no cookie and no token → 401", async () => {
    setDeps(makeDeps());
    const res = await register(req("POST", REGISTER_PATH, { headers: SAME, body: body() }), params({}));
    expect(res.status).toBe(401);
  });

  it("native apps still register FCM with their token", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { token } = await pairDevice(deps, "phone");
    const res = await register(req("POST", REGISTER_PATH, { token, body: { fcmToken: "fcm-p", device: "phone" } }), params({}));
    expect(res.status).toBe(200);
    expect(await deps.repos.devices.pushTokens()).toContain("fcm-p");
  });
});

describe("register: signed-out sessions and bearer precedence", () => {
  it("a signed-out session gets 401 on POST and DELETE, and nothing is stored", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const t = await signSession(deps, SESSION_SECRET);
    const c = `${SESSION_COOKIE}=${t.value}`;
    const session = t.session;
    await endWebSession(deps, session);
    const post = await register(req("POST", REGISTER_PATH, { headers: { cookie: c, ...SAME }, body: body() }), params({}));
    expect(post.status).toBe(401);
    const del = await unregister(req("DELETE", REGISTER_PATH, { headers: { cookie: c, ...SAME } }), params({}));
    expect(del.status).toBe(401);
    for (const d of await webDevices(deps)) expect(await deps.webPushSubs.get(d.id)).toBeNull();
  });

  it("a bearer token wins over a cookie: a phone token + cookie is the phone (webpush refused, DELETE refused)", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { token } = await pairDevice(deps, "phone");
    const c = await cookie();
    const post = await register(req("POST", REGISTER_PATH, { token, headers: { cookie: c, ...SAME }, body: body() }), params({}));
    expect(post.status).toBe(400);
    expect((await post.json()).code).toBe("transport_not_allowed");
    const del = await unregister(req("DELETE", REGISTER_PATH, { token, headers: { cookie: c, ...SAME } }), params({}));
    expect(del.status).toBe(400);
    expect(await webDevices(deps)).toEqual([]);
  });
});

describe("DELETE /api/devices/register (turn alerts off)", () => {
  it("clears this browser's subscription and its endpoint index; idempotent", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const fetchFn = await sessionFetch();
    await fetchFn(REGISTER_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body()) });
    const [web] = await webDevices(deps);
    expect(await deps.webPushSubs.get(web!.id)).not.toBeNull();
    const r1 = await fetchFn(REGISTER_PATH, { method: "DELETE" });
    expect(r1.status).toBe(200);
    expect(await deps.webPushSubs.get(web!.id)).toBeNull();
    expect(deps.kv.keys().filter((k) => k.startsWith("t:webpush:ep:"))).toEqual([]);
    const r2 = await fetchFn(REGISTER_PATH, { method: "DELETE" });
    expect(r2.status).toBe(200);
  });

  it("only clears the calling browser, not other browsers", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const a = await sessionFetch();
    const b = await sessionFetch();
    await a(REGISTER_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body()) });
    await b(REGISTER_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body("https://web.push.apple.com/Other")) });
    await b(REGISTER_PATH, { method: "DELETE" });
    const subs = await Promise.all((await webDevices(deps)).map((d) => deps.webPushSubs.get(d.id)));
    expect(subs.filter(Boolean).map((s) => s!.endpoint)).toEqual([FCM_EP]);
  });

  it("works with VAPID off, refuses cross-site, and refuses native devices", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const fetchFn = await sessionFetch();
    await fetchFn(REGISTER_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body()) });
    const [web] = await webDevices(deps);
    const cross = await unregister(req("DELETE", REGISTER_PATH, { headers: { cookie: await cookie(), "sec-fetch-site": "cross-site" } }), params({}));
    expect(cross.status).toBe(403);
    deps.webPushFake.enabled = false;
    expect((await fetchFn(REGISTER_PATH, { method: "DELETE" })).status).toBe(200);
    expect(await deps.webPushSubs.get(web!.id)).toBeNull();
    const { token } = await pairDevice(deps, "phone");
    const res = await unregister(req("DELETE", REGISTER_PATH, { token }), params({}));
    expect(res.status).toBe(400);
  });
});

// ---- browser helper ----

const CHROME_ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";

function env(over: Partial<AlertsEnv> = {}): AlertsEnv {
  return { secure: true, userAgent: CHROME_ANDROID, maxTouchPoints: 5, standalone: false, permission: "default", hasServiceWorker: true, hasPushManager: true, ...over };
}

describe("alertsSupport", () => {
  it("offers the button in Android Chrome and desktop browsers in a tab", () => {
    expect(alertsSupport(env())).toBe("available");
    expect(alertsSupport(env({ userAgent: MAC, maxTouchPoints: 0 }))).toBe("available");
  });
  it("iPhone and iPad (incl. desktop-mode iPadOS) in a Safari tab need the Home Screen app", () => {
    expect(alertsSupport(env({ userAgent: IPHONE }))).toBe("ios_needs_home_screen");
    // Safari tabs on iOS have no PushManager at all; the hint still wins over "unsupported".
    expect(alertsSupport(env({ userAgent: IPHONE, hasPushManager: false, permission: null }))).toBe("ios_needs_home_screen");
    expect(alertsSupport(env({ userAgent: MAC, maxTouchPoints: 5 }))).toBe("ios_needs_home_screen");
    expect(isAppleMobile({ userAgent: MAC, maxTouchPoints: 0 })).toBe(false);
    expect(alertsSupport(env({ userAgent: IPHONE, standalone: true }))).toBe("available");
  });
  it("denied and unsupported", () => {
    expect(alertsSupport(env({ permission: "denied" }))).toBe("denied");
    expect(alertsSupport(env({ secure: false }))).toBe("unsupported");
    expect(alertsSupport(env({ hasPushManager: false }))).toBe("unsupported");
    expect(alertsSupport(env({ hasServiceWorker: false }))).toBe("unsupported");
    expect(alertsSupport(env({ permission: null }))).toBe("unsupported");
  });
});

describe("vapidKeyBytes / subscriptionBody", () => {
  it("decodes a 65-byte uncompressed P-256 key, refuses anything else", () => {
    const b = vapidKeyBytes(VAPID)!;
    expect(b).toHaveLength(65);
    expect(b[0]).toBe(4);
    expect(Buffer.from(b).toString("base64url")).toBe(VAPID);
    expect(vapidKeyBytes(VAPID + "==")).not.toBeNull();
    expect(vapidKeyBytes("BFakeVapidPublicKey")).toBeNull();
    expect(vapidKeyBytes("")).toBeNull();
    expect(vapidKeyBytes("not base64!")).toBeNull();
    expect(vapidKeyBytes(Buffer.concat([Buffer.from([2]), randomBytes(64)]).toString("base64url"))).toBeNull();
  });
  it("takes only endpoint + keys, and only on an allowlisted push service", () => {
    const pm = new FakePushManager();
    expect(subscriptionBody(new FakeSub(FCM_EP, null, pm))).toEqual({ endpoint: FCM_EP, keys: { p256dh: P256DH, auth: AUTH } });
    expect(subscriptionBody(new FakeSub("https://169.254.169.254/x", null, pm))).toBeNull();
  });
});

describe("turnOnAlerts", () => {
  it("end to end as the session: asks, subscribes with the VAPID key, lands on this browser's device", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const pm = new FakePushManager();
    const { deps: b, asked } = browserDeps(await sessionFetch(), pm);
    expect(await turnOnAlerts(VAPID, b)).toEqual({ ok: true });
    expect(asked).toHaveLength(1);
    expect(Buffer.from(pm.subscribeCalls[0]!).toString("base64url")).toBe(VAPID);
    const [web] = await webDevices(deps);
    expect((await deps.webPushSubs.get(web!.id))?.endpoint).toBe(FCM_EP);
    expect(await browserSubscribed(VAPID, b)).toBe(true);
    expect(await browserSubscribed(OTHER_VAPID, b)).toBe(false);
  });

  it("posts only to the register path, same-origin, no redirects", async () => {
    const f = fixedFetch(200);
    const { deps: b } = browserDeps(f, new FakePushManager());
    await turnOnAlerts(VAPID, b);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.path).toBe(REGISTER_PATH);
    expect(f.calls[0]!.init).toMatchObject({ method: "POST", credentials: "same-origin", redirect: "error" });
    expect(JSON.parse(String(f.calls[0]!.init.body))).toEqual({ transport: "webpush", subscription: { endpoint: FCM_EP, keys: { p256dh: P256DH, auth: AUTH } } });
  });

  it("permission refused: nothing subscribed, nothing posted", async () => {
    const f = fixedFetch(200);
    const pm = new FakePushManager();
    const { deps: denied } = browserDeps(f, pm, "denied");
    expect(await turnOnAlerts(VAPID, denied)).toMatchObject({ ok: false, error: expect.stringContaining("blocked") });
    const { deps: dismissed } = browserDeps(f, pm, "default");
    expect(await turnOnAlerts(VAPID, dismissed)).toMatchObject({ ok: false, error: expect.stringContaining("Tap again") });
    expect(pm.subscribeCalls).toEqual([]);
    expect(f.calls).toEqual([]);
  });

  it("no service worker: a clear error, nothing posted", async () => {
    const f = fixedFetch(200);
    const { deps: b } = browserDeps(f, null);
    const out = await turnOnAlerts(VAPID, b);
    expect(out).toMatchObject({ ok: false });
    expect(f.calls).toEqual([]);
  });

  it("a bad server key never prompts", async () => {
    const f = fixedFetch(200);
    const { deps: b, asked } = browserDeps(f, new FakePushManager());
    expect((await turnOnAlerts("BFakeVapidPublicKey", b)).ok).toBe(false);
    expect(asked).toEqual([]);
  });

  it("reuses a subscription made with the same key; replaces one made with another key", async () => {
    const f = fixedFetch(200);
    const pm = new FakePushManager();
    const same = new FakeSub(FCM_EP, vapidKeyBytes(VAPID), pm);
    pm.current = same;
    const { deps: b } = browserDeps(f, pm);
    await turnOnAlerts(VAPID, b);
    expect(pm.subscribeCalls).toEqual([]);
    expect(same.unsubscribed).toBe(false);

    const old = new FakeSub(FCM_EP, vapidKeyBytes(OTHER_VAPID), pm);
    pm.current = old;
    await turnOnAlerts(VAPID, b);
    expect(old.unsubscribed).toBe(true);
    expect(pm.subscribeCalls).toHaveLength(1);
  });

  it("a subscription that doesn't report its key: shown as on, but a tap re-subscribes", async () => {
    const f = fixedFetch(200);
    const pm = new FakePushManager();
    const unknown = new FakeSub(FCM_EP, null, pm);
    pm.current = unknown;
    const { deps: b } = browserDeps(f, pm);
    expect(await browserSubscribed(VAPID, b)).toBe(true);
    await turnOnAlerts(VAPID, b);
    expect(unknown.unsubscribed).toBe(true);
    expect(pm.subscribeCalls).toHaveLength(1);
  });

  it("brain refuses → a subscription made here is undone; a pre-existing one is kept", async () => {
    const pm = new FakePushManager();
    const { deps: b } = browserDeps(fixedFetch(503, { code: "webpush_disabled" }), pm);
    const out = await turnOnAlerts(VAPID, b);
    expect(out).toEqual({ ok: false, error: "Alerts aren't set up on this SideKiqq server yet." });
    expect(pm.current).toBeNull();

    const kept = new FakeSub(FCM_EP, vapidKeyBytes(VAPID), pm);
    pm.current = kept;
    await turnOnAlerts(VAPID, b);
    expect(kept.unsubscribed).toBe(false);
  });

  it("an endpoint off the allowlist is never posted", async () => {
    const f = fixedFetch(200);
    const pm = new FakePushManager();
    pm.endpoint = "https://evil.example/push";
    const { deps: b } = browserDeps(f, pm);
    expect((await turnOnAlerts(VAPID, b)).ok).toBe(false);
    expect(f.calls).toEqual([]);
    expect(pm.current).toBeNull();
  });

  it("401 → sign in; network error → offline message", async () => {
    const { deps: b } = browserDeps(fixedFetch(401, { code: "unauthorized" }), new FakePushManager());
    expect(await turnOnAlerts(VAPID, b)).toEqual({ ok: false, error: ALERTS_SESSION_EXPIRED, signIn: true });
    const pmC = new FakePushManager();
    const { deps: c } = browserDeps(async () => {
      throw new TypeError("Failed to fetch");
    }, pmC);
    expect(await turnOnAlerts(VAPID, c)).toEqual({ ok: false, error: "Couldn't reach SideKiqq. Check the connection and try again." });
    expect(pmC.current).toBeNull(); // the subscription this tap made was undone
  });

  it("subscribe failure is reported, nothing posted", async () => {
    const f = fixedFetch(200);
    const pm = new FakePushManager();
    pm.failSubscribe = true;
    const { deps: b } = browserDeps(f, pm);
    expect((await turnOnAlerts(VAPID, b)).ok).toBe(false);
    expect(f.calls).toEqual([]);
  });
});

describe("turnOffAlerts", () => {
  it("end to end: the brain forgets it, then the browser unsubscribes", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const pm = new FakePushManager();
    const { deps: b } = browserDeps(await sessionFetch(), pm);
    await turnOnAlerts(VAPID, b);
    const sub = pm.current!;
    expect(await turnOffAlerts(b)).toEqual({ ok: true });
    expect(sub.unsubscribed).toBe(true);
    for (const d of await webDevices(deps)) expect(await deps.webPushSubs.get(d.id)).toBeNull();
  });

  it("if the brain call fails, the browser stays subscribed (so on/off stays truthful)", async () => {
    const pm = new FakePushManager();
    pm.current = new FakeSub(FCM_EP, vapidKeyBytes(VAPID), pm);
    const f = fixedFetch(500, {});
    const { deps: b } = browserDeps(f, pm);
    expect((await turnOffAlerts(b)).ok).toBe(false);
    expect(pm.current?.unsubscribed).toBe(false);
    expect(f.calls[0]!.init.method).toBe("DELETE");
  });
});

describe("Devices screen wiring (static)", () => {
  it("subscribes only from the button's click handler", async () => {
    const { readFileSync } = await import("node:fs");
    const path = await import("node:path");
    const src = readFileSync(path.resolve(__dirname, "../src/app/(dashboard)/dashboard/devices/AlertsToggle.tsx"), "utf8");
    // turnOnAlerts appears once, inside toggle(), which only the button's onClick calls.
    expect(src.match(/turnOnAlerts\(/g)).toHaveLength(1);
    expect(src).toMatch(/async function toggle\(\)[\s\S]*turnOnAlerts\(/);
    expect(src).toMatch(/onClick=\{toggle\}/);
    const effect = /useEffect\(\(\) => \{([\s\S]*?)\n  \}, \[/.exec(src)?.[1] ?? "";
    expect(effect).not.toMatch(/turnOnAlerts|requestPermission|subscribe\(/);
  });
});
