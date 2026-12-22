import vm from "node:vm";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDeps } from "@/lib/deps";
import { SESSION_COOKIE } from "@/lib/dashboard/session";
import { signSession } from "./session-helpers";
import { alertPrivacyNotice } from "@/lib/dashboard/alert-privacy";
import { deliverAlert } from "@/lib/push/alerts";
import { AlertSettingsStore, shouldHideAlertContent } from "@/lib/push/alert-settings";
import { buildWebPushPayload, deliverWebPush, HIDDEN_ALERT_BODY, HIDDEN_ALERT_TITLE } from "@/lib/push/web-alerts";
import { renderServiceWorker } from "@/lib/pwa/sw";
import type { KV } from "@/lib/kv";
import type { WebPushSubscription } from "@/lib/models";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { HideContentSwitch } from "@/app/(dashboard)/dashboard/devices/HideContentSwitch";
import { makeDeps, MemoryKV, pairDevice, type TestDeps } from "./fakes";

/** "Alerts hide content" (docs/WEBAPP.md §5): account setting, Web Push payload, Devices action. */

const P256DH = Buffer.concat([Buffer.from([4]), randomBytes(64)]).toString("base64url");
const AUTH = randomBytes(16).toString("base64url");
const EP = "https://fcm.googleapis.com/fcm/send/hide123:APA91bXYZ";
const sub = (endpoint = EP): WebPushSubscription => ({ endpoint, keys: { p256dh: P256DH, auth: AUTH } });

const SECRET = "test-session-secret-0123456789abcdef";
const jar = new Map<string, string>();

class Redirect extends Error {
  constructor(readonly to: string) {
    super(`redirect ${to}`);
  }
}

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) => (jar.has(n) ? { name: n, value: jar.get(n)! } : undefined),
    set: (n: string, v: string) => jar.set(n, v),
    delete: (n: string) => jar.delete(n),
  }),
  headers: async () => new Headers(),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Redirect(to);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));

async function redirectOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof Redirect) return e.to;
    throw e;
  }
  throw new Error("expected a redirect");
}

function form(fields: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

/** A KV whose reads of one key fail, to check fail-closed behaviour. */
function failingReads(kv: KV, match: (key: string) => boolean): KV {
  return new Proxy(kv, {
    get(target, prop, recv) {
      if (prop === "get") return async (key: string) => (match(key) ? Promise.reject(new Error("redis down")) : target.get(key));
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

async function setup(): Promise<TestDeps> {
  const deps = makeDeps();
  setDeps(deps);
  const web = await pairDevice(deps, "web");
  await deps.webPushSubs.set(web.device.id, sub());
  return deps;
}

const ALERT = {
  title: "Overdue: Dana Kim at Acme",
  body: "You promised Dana the revised agreement by Friday.",
  data: { kind: "commitment_overdue", importance: "CRITICAL", commitmentId: "c1", client: "Acme", threadId: "t-9" },
};

beforeEach(() => {
  jar.clear();
  process.env.SESSION_SECRET = SECRET;
});
afterEach(() => {
  setDeps(null);
  delete process.env.SESSION_SECRET;
  vi.restoreAllMocks();
});

describe("AlertSettingsStore", () => {
  it("defaults to showing content; stores the switch under the tenant prefix", async () => {
    const kv = new MemoryKV();
    const a = new AlertSettingsStore(kv, "tenantA");
    const b = new AlertSettingsStore(kv, "tenantB");
    expect(await a.get()).toEqual({ hideContent: false });
    await a.setHideContent(true);
    expect(await a.get()).toEqual({ hideContent: true });
    expect(await kv.get("tenantA:settings:alerts")).toBe('{"hideContent":true}');
    // Another tenant's setting is its own.
    expect(await b.get()).toEqual({ hideContent: false });
    await a.setHideContent(false);
    expect(await a.get()).toEqual({ hideContent: false });
  });

  it("an unreadable record throws, and delivery treats it (and a store outage) as hidden", async () => {
    const kv = new MemoryKV();
    const s = new AlertSettingsStore(kv, "t");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const raw of ["{not json", "null", '{"hideContent":"no"}', "[]"]) {
      await kv.set("t:settings:alerts", raw);
      await expect(s.get()).rejects.toThrow();
      expect(await shouldHideAlertContent(s)).toBe(true);
    }
    const down = new AlertSettingsStore(failingReads(new MemoryKV(), () => true), "t");
    expect(await shouldHideAlertContent(down)).toBe(true);
  });
});

describe("Web Push payload with hidden content", () => {
  it("only the generic title/body, kind and importance: no alert text, client or ids", () => {
    const p = buildWebPushPayload(ALERT, { hideContent: true });
    expect(p).toEqual({ title: HIDDEN_ALERT_TITLE, body: HIDDEN_ALERT_BODY, kind: "commitment_overdue", importance: "CRITICAL" });
    const json = JSON.stringify(p);
    for (const leak of ["Dana", "Acme", "agreement", "c1", "t-9"]) expect(json).not.toContain(leak);
  });

  it("unknown kind/importance are still dropped; without the option nothing changes", () => {
    expect(buildWebPushPayload({ title: "x", body: "y", data: { kind: "open_url", importance: "MEGA" } }, { hideContent: true })).toEqual({
      title: HIDDEN_ALERT_TITLE,
      body: HIDDEN_ALERT_BODY,
    });
    expect(buildWebPushPayload(ALERT)).toEqual(buildWebPushPayload(ALERT, { hideContent: false }));
    expect(buildWebPushPayload(ALERT).title).toBe(ALERT.title);
  });
});

describe("deliverAlert with the setting", () => {
  it("off (default): browsers get the alert text as before", async () => {
    const deps = await setup();
    await deliverAlert(deps, ALERT);
    expect(JSON.parse(deps.webPushFake.sent[0]!.payload).title).toBe(ALERT.title);
  });

  it("on: browsers get the generic alert; the alert log and FCM keep the full text; urgency unchanged", async () => {
    const deps = await setup();
    const phone = await pairDevice(deps, "phone");
    await deps.repos.devices.setFcmToken(phone.device.id, "fcm-p", "phone");
    await deps.alertSettings.setHideContent(true);
    expect(await deliverAlert(deps, ALERT)).toBe(1);
    const s = deps.webPushFake.sent[0]!;
    expect(JSON.parse(s.payload)).toEqual({ title: HIDDEN_ALERT_TITLE, body: HIDDEN_ALERT_BODY, kind: "commitment_overdue", importance: "CRITICAL" });
    expect(s.opts.urgency).toBe("high");
    // In-app surfaces are behind sign-in and keep the text.
    const log = await deps.repos.alerts.since(null);
    expect(log.items.at(-1)).toMatchObject({ title: ALERT.title, body: ALERT.body });
    // Native apps aren't covered by this slice.
    expect(deps.pushFake.sent[0]!.msg.title).toBe(ALERT.title);
  });

  it("setting unreadable at send time: hidden, and the alert still goes out", async () => {
    const deps = await setup();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const broken = { ...deps, alertSettings: new AlertSettingsStore(failingReads(deps.kv, (k) => k.endsWith(":settings:alerts")), "t") };
    expect(await deliverWebPush(broken, ALERT)).toEqual({ sent: 1, attempted: 1 });
    expect(JSON.parse(deps.webPushFake.sent[0]!.payload).title).toBe(HIDDEN_ALERT_TITLE);
  });

  it("no subscribed browser: the setting isn't even read", async () => {
    const deps = makeDeps();
    const spy = vi.spyOn(deps.alertSettings, "get");
    await deliverWebPush(deps, ALERT);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("service worker shows the hidden payload as is", () => {
  it("generic title/body, CRITICAL still stays on screen, tap still routes by kind", async () => {
    const shown: { title: string; options: any }[] = [];
    const listeners: Record<string, ((e: any) => void)[]> = {};
    const self = {
      location: new URL("https://app.sidekiqq.test/service-worker"),
      addEventListener: (t: string, fn: (e: any) => void) => (listeners[t] ??= []).push(fn),
      skipWaiting: async () => undefined,
      registration: { showNotification: async (title: string, options: any) => void shown.push({ title, options }) },
      clients: { claim: async () => undefined, matchAll: async () => [], openWindow: async () => null },
    };
    vm.runInContext(renderServiceWorker("test"), vm.createContext({ self, caches: {}, fetch: async () => undefined, URL, Promise, console, Object }));
    const payload = buildWebPushPayload(ALERT, { hideContent: true });
    let p: Promise<unknown> = Promise.resolve();
    for (const fn of listeners.push ?? []) fn({ data: { json: () => payload }, waitUntil: (x: Promise<unknown>) => (p = x) });
    await p;
    expect(shown).toHaveLength(1);
    expect(shown[0]!.title).toBe(HIDDEN_ALERT_TITLE);
    expect(shown[0]!.options.body).toBe(HIDDEN_ALERT_BODY);
    expect(shown[0]!.options.requireInteraction).toBe(true);
    expect(shown[0]!.options.tag).toBeUndefined();
    expect(shown[0]!.options.data.kind).toBe("commitment_overdue");
  });
});

describe("setAlertsHideContentAction (Devices screen)", () => {
  it("needs the owner session", async () => {
    const { setAlertsHideContentAction } = await import("@/app/(dashboard)/dashboard/actions");
    const deps = makeDeps();
    setDeps(deps);
    expect(await redirectOf(setAlertsHideContentAction(form({ on: "1" })))).toBe("/login");
    expect(await deps.alertSettings.get()).toEqual({ hideContent: false });
  });

  it("turns hiding on and off; refuses other values; a save failure is reported", async () => {
    const { setAlertsHideContentAction } = await import("@/app/(dashboard)/dashboard/actions");
    const deps = makeDeps();
    setDeps(deps);
    jar.set(SESSION_COOKIE, (await signSession(deps, SECRET)).value);
    expect(await redirectOf(setAlertsHideContentAction(form({ on: "1" })))).toBe("/dashboard/devices?done=alerts_hidden");
    expect(await deps.alertSettings.get()).toEqual({ hideContent: true });
    expect(await redirectOf(setAlertsHideContentAction(form({ on: "true" })))).toBe("/dashboard/devices?error=alerts_save");
    expect(await redirectOf(setAlertsHideContentAction(form({})))).toBe("/dashboard/devices?error=alerts_save");
    expect(await deps.alertSettings.get()).toEqual({ hideContent: true });
    expect(await redirectOf(setAlertsHideContentAction(form({ on: "0" })))).toBe("/dashboard/devices?done=alerts_shown");
    expect(await deps.alertSettings.get()).toEqual({ hideContent: false });

    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(deps.alertSettings, "setHideContent").mockRejectedValue(new Error("redis down"));
    expect(await redirectOf(setAlertsHideContentAction(form({ on: "1" })))).toBe("/dashboard/devices?error=alerts_save");
  });

  it("notice texts come from fixed codes only", () => {
    expect(alertPrivacyNotice({ done: "alerts_hidden" })?.tone).toBe("success");
    expect(alertPrivacyNotice({ error: "alerts_save" })?.tone).toBe("danger");
    expect(alertPrivacyNotice({ done: "<script>" })).toBeNull();
    expect(alertPrivacyNotice({ done: "__proto__", error: "constructor" })).toBeNull();
    expect(alertPrivacyNotice({})).toBeNull();
  });
});

describe("HideContentSwitch markup", () => {
  const html = (hidden: boolean | null) => renderToStaticMarkup(createElement(HideContentSwitch, { hidden }));
  it("on: checked switch that posts on=0", () => {
    const h = html(true);
    expect(h).toContain('role="switch"');
    expect(h).toContain('aria-checked="true"');
    expect(h).toMatch(/name="on" value="0"/);
  });
  it("off: unchecked switch that posts on=1", () => {
    const h = html(false);
    expect(h).toContain('aria-checked="false"');
    expect(h).toMatch(/name="on" value="1"/);
  });
  it("unreadable: no switch pretending a state, a button that saves hidden", () => {
    const h = html(null);
    expect(h).not.toContain('role="switch"');
    expect(h).not.toContain("aria-checked");
    expect(h).toContain("Keep content hidden");
    expect(h).toMatch(/name="on" value="1"/);
  });
});
