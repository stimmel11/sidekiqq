/**
 * "Turn on alerts" in the browser (web app slice 3b, docs/WEBAPP.md §5). Client-safe: no server
 * imports; every browser API is injected so the flow is testable in Node.
 *
 *  - Subscribing happens only from `turnOnAlerts`, which the Devices screen calls from the button's
 *    tap handler, never on page load.
 *  - The subscription is posted as the signed-in session to `POST /api/devices/register`
 *    (`transport: "webpush"`), so it lands on this browser's own `web` device. Turning off
 *    unsubscribes in the browser and calls `DELETE /api/devices/register`.
 *  - On iOS/iPadOS Web Push exists only in a Home Screen web app (16.4+); in a Safari tab the
 *    screen shows "Add to Home Screen to get alerts" instead of the button.
 *
 * Alerts only inform. Nothing here, and nothing a notification can do, sends a message: the only
 * send path stays `POST /api/drafts/:id/approve` from the Drafts confirm dialog.
 */

import { isAllowedPushEndpoint } from "./endpoint";

export const REGISTER_PATH = "/api/devices/register";

/** The subset of `fetch` used here (injectable for tests). */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** Just what we use of `PushSubscription`. */
export interface PushSubscriptionLike {
  readonly endpoint: string;
  readonly options?: { readonly applicationServerKey?: ArrayBuffer | null };
  toJSON(): { endpoint?: string; keys?: Record<string, string | undefined> };
  unsubscribe(): Promise<boolean>;
}

export interface PushManagerLike {
  getSubscription(): Promise<PushSubscriptionLike | null>;
  subscribe(opts: { userVisibleOnly: true; applicationServerKey: Uint8Array }): Promise<PushSubscriptionLike>;
}

export interface AlertsEnv {
  /** `window.isSecureContext`. */
  secure: boolean;
  /** `navigator.userAgent` and `navigator.maxTouchPoints` (iPadOS reports a Mac UA). */
  userAgent: string;
  maxTouchPoints: number;
  /** Running as an installed Home Screen app (`display-mode: standalone` or `navigator.standalone`). */
  standalone: boolean;
  /** `Notification.permission`, or null when there is no Notification API. */
  permission: NotificationPermission | null;
  /** Whether `navigator.serviceWorker` and `PushManager` exist. */
  hasServiceWorker: boolean;
  hasPushManager: boolean;
}

export type AlertsSupport =
  /** Can show the button. */
  | "available"
  /** iPhone/iPad in a Safari tab: alerts need the Home Screen app. */
  | "ios_needs_home_screen"
  /** The owner blocked notifications for this site. */
  | "denied"
  /** This browser can't receive Web Push (or the page isn't on https). */
  | "unsupported";

export function isAppleMobile(env: Pick<AlertsEnv, "userAgent" | "maxTouchPoints">): boolean {
  if (/\b(iPhone|iPad|iPod)\b/.test(env.userAgent)) return true;
  // iPadOS 13+ Safari asks for the desktop site by default: a "Macintosh" UA with a touch screen.
  return /\bMacintosh\b/.test(env.userAgent) && env.maxTouchPoints > 1;
}

/** What the Devices screen can offer in this browser, before anything is asked for. */
export function alertsSupport(env: AlertsEnv): AlertsSupport {
  if (isAppleMobile(env) && !env.standalone) return "ios_needs_home_screen";
  if (!env.secure || !env.hasServiceWorker || !env.hasPushManager || env.permission === null) return "unsupported";
  if (env.permission === "denied") return "denied";
  return "available";
}

/** VAPID public key (base64url, uncompressed P-256 point) → the bytes `applicationServerKey` takes. */
export function vapidKeyBytes(key: string): Uint8Array | null {
  const k = key.trim();
  if (!/^[A-Za-z0-9_-]+=*$/.test(k)) return null;
  const b64 = k.replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/");
  let bin: string;
  try {
    bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  } catch {
    return null;
  }
  if (bin.length !== 65 || bin.charCodeAt(0) !== 0x04) return null;
  const out = new Uint8Array(65);
  for (let i = 0; i < 65; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Whether a subscription was made with key `b`. A browser that doesn't report the key (`options`
 * missing) counts as `unknown`: a match for the button label, a mismatch when turning on (so the
 * tap re-subscribes rather than registering a subscription the brain may not be able to push to).
 */
function sameKey(a: ArrayBuffer | null | undefined, b: Uint8Array, unknown: boolean): boolean {
  if (!a) return unknown;
  const x = new Uint8Array(a);
  if (x.length !== b.length) return false;
  for (let i = 0; i < x.length; i++) if (x[i] !== b[i]) return false;
  return true;
}

/** The `{ endpoint, keys: { p256dh, auth } }` body, or null when the browser handed us something else. */
export function subscriptionBody(sub: PushSubscriptionLike): { endpoint: string; keys: { p256dh: string; auth: string } } | null {
  let raw: ReturnType<PushSubscriptionLike["toJSON"]>;
  try {
    raw = sub.toJSON();
  } catch {
    return null;
  }
  const endpoint = raw?.endpoint;
  const p256dh = raw?.keys?.p256dh;
  const auth = raw?.keys?.auth;
  if (typeof endpoint !== "string" || typeof p256dh !== "string" || typeof auth !== "string") return null;
  if (!isAllowedPushEndpoint(endpoint)) return null;
  return { endpoint, keys: { p256dh, auth } };
}

export type AlertsOutcome = { ok: true } | { ok: false; error: string; signIn?: true };

export const ALERTS_SESSION_EXPIRED = "Your session has expired. Sign in again.";
const OFFLINE = "Couldn't reach SideKiqq. Check the connection and try again.";
const NO_WORKER = "The app's background worker isn't running yet. Reload the page and try again.";
const DISMISSED = "Notifications weren't allowed. Tap again and choose Allow.";
const DENIED = "Notifications are blocked for this site. Allow them in the browser's site settings, then try again.";
const NOT_CONFIGURED = "Alerts aren't set up on this SideKiqq server yet.";
const BAD_SUBSCRIPTION = "This browser's push service isn't supported. Try Chrome, Edge, Firefox or Safari.";

const ROUTE_CODES: Record<string, string> = {
  webpush_disabled: NOT_CONFIGURED,
  transport_not_allowed: "Only a signed-in browser can turn alerts on here.",
  cross_site: "The request was refused by the browser check; nothing was changed. Reload the page and try again.",
  unauthorized: ALERTS_SESSION_EXPIRED,
};

async function call(fetchFn: FetchLike, method: "POST" | "DELETE", body?: unknown): Promise<AlertsOutcome> {
  let res: Response;
  try {
    res = await fetchFn(REGISTER_PATH, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    return { ok: false, error: OFFLINE };
  }
  if (res.ok) return { ok: true };
  let parsed: Record<string, unknown> = {};
  try {
    const j: unknown = await res.json();
    if (j && typeof j === "object") parsed = j as Record<string, unknown>;
  } catch {
    // non-JSON reply; the status is enough
  }
  if (res.status === 401) return { ok: false, error: ALERTS_SESSION_EXPIRED, signIn: true };
  const code = typeof parsed.code === "string" && Object.hasOwn(ROUTE_CODES, parsed.code) ? ROUTE_CODES[parsed.code] : undefined;
  if (code) return { ok: false, error: code };
  if (res.status === 400) return { ok: false, error: BAD_SUBSCRIPTION };
  return { ok: false, error: `Couldn't change alerts (${res.status}). Try again.` };
}

export interface AlertsDeps {
  fetch: FetchLike;
  /** `Notification.requestPermission`. Called only from the tap. */
  requestPermission: () => Promise<NotificationPermission>;
  /** This page's service worker registration's push manager, or null if no worker is active. */
  pushManager: () => Promise<PushManagerLike | null>;
}

/**
 * Ask for permission, subscribe (reusing a matching subscription, replacing one made with another
 * VAPID key) and register it with the brain. If the brain refuses, a subscription made here is
 * undone so the browser and the brain agree. Call only from a user tap.
 */
export async function turnOnAlerts(vapidPublicKey: string, deps: AlertsDeps): Promise<AlertsOutcome> {
  const key = vapidKeyBytes(vapidPublicKey);
  if (!key) return { ok: false, error: NOT_CONFIGURED };
  let permission: NotificationPermission;
  try {
    permission = await deps.requestPermission();
  } catch {
    return { ok: false, error: DENIED };
  }
  if (permission === "denied") return { ok: false, error: DENIED };
  if (permission !== "granted") return { ok: false, error: DISMISSED };
  const pm = await deps.pushManager().catch(() => null);
  if (!pm) return { ok: false, error: NO_WORKER };

  let sub: PushSubscriptionLike | null = await pm.getSubscription().catch(() => null);
  let createdHere = false;
  if (sub && !sameKey(sub.options?.applicationServerKey, key, false)) {
    // Made with an older (or unreported) VAPID key: the brain may not be able to push to it. Replace it.
    await sub.unsubscribe().catch(() => false);
    sub = null;
  }
  if (!sub) {
    try {
      sub = await pm.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      createdHere = true;
    } catch {
      return { ok: false, error: "The browser couldn't turn on push alerts. Try again, or check the site's notification settings." };
    }
  }
  const body = subscriptionBody(sub);
  if (!body) {
    if (createdHere) await sub.unsubscribe().catch(() => false);
    return { ok: false, error: BAD_SUBSCRIPTION };
  }
  const out = await call(deps.fetch, "POST", { transport: "webpush", subscription: body });
  if (!out.ok && createdHere) await sub.unsubscribe().catch(() => false);
  return out;
}

/**
 * Stop alerts in this browser: tell the brain first (so a failed browser unsubscribe can't leave
 * the brain pushing), then unsubscribe locally. The brain call is idempotent.
 */
export async function turnOffAlerts(deps: Pick<AlertsDeps, "fetch" | "pushManager">): Promise<AlertsOutcome> {
  const out = await call(deps.fetch, "DELETE");
  if (!out.ok) return out;
  const pm = await deps.pushManager().catch(() => null);
  const sub = pm ? await pm.getSubscription().catch(() => null) : null;
  if (sub) await sub.unsubscribe().catch(() => false);
  return { ok: true };
}

/** Whether this browser holds a push subscription made with `vapidPublicKey` (for the initial button state). */
export async function browserSubscribed(vapidPublicKey: string, deps: Pick<AlertsDeps, "pushManager">): Promise<boolean> {
  const key = vapidKeyBytes(vapidPublicKey);
  if (!key) return false;
  const pm = await deps.pushManager().catch(() => null);
  const sub = pm ? await pm.getSubscription().catch(() => null) : null;
  return !!sub && sameKey(sub.options?.applicationServerKey, key, true);
}
