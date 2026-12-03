/**
 * Alert fallback for the web app (web app slice 3b-ii, docs/WEBAPP.md §5). Client-safe: imported by
 * the dashboard's AlertsFallback component. While the app is open it reads `GET /api/alerts` as
 * the signed-in session every 60 s (cursor kept in memory only), so alerts still show where Web
 * Push is denied, unsupported or turned off.
 *
 * Only alerts that arrive after the page opened are shown: the first read pages through the log
 * and keeps just the cursor. Cards only inform and link to a fixed dashboard path by `kind` (the
 * same list the service worker uses); nothing here can approve or send anything.
 */

/** The subset of `fetch` used here (injectable for tests). */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export const ALERT_POLL_MS = 60_000;
/** At most this many alert cards on screen (newest first). */
export const MAX_ALERT_CARDS = 5;
/** The baseline read pages through at most this many pages of 100. */
export const BASELINE_MAX_PAGES = 20;
/** A later read pages through at most this many pages; the rest comes on the next poll. */
export const POLL_MAX_PAGES = 3;
const PAGE_LIMIT = 100;
const TITLE_MAX = 120;
const BODY_MAX = 600;

/** Same mapping as ALERT_PATHS in `lib/pwa/sw.template.js` (a test keeps them equal). */
export const ALERT_PATHS: Readonly<Record<string, string>> = Object.freeze({
  email: "/dashboard",
  commitment_overdue: "/dashboard/commitments",
  connection_needs_reauth: "/dashboard/connections",
});
export const DEFAULT_ALERT_PATH = "/dashboard";

export function alertPath(kind: unknown): string {
  return typeof kind === "string" && Object.prototype.hasOwnProperty.call(ALERT_PATHS, kind) ? ALERT_PATHS[kind]! : DEFAULT_ALERT_PATH;
}

/** The fields a card uses. Anything else in the reply is ignored. */
export interface AlertCard {
  id: string;
  title: string;
  body: string;
  kind: string;
  critical: boolean;
}

const CURSOR = /^\d{1,15}$/;
const str = (v: unknown): v is string => typeof v === "string";

function clip(v: string, max: number): string {
  const t = v.trim();
  return t.length <= max ? t : t.slice(0, max - 1) + "…";
}

export type AlertsPage = { ok: true; items: AlertCard[]; cursor: string; more: boolean } | { ok: false; status: number };

/** One page of `GET /api/alerts`. Malformed rows are dropped; a malformed cursor fails the page. */
export async function fetchAlertsPage(since: string | null, fetchImpl: FetchLike = fetch): Promise<AlertsPage> {
  if (since !== null && !CURSOR.test(since)) return { ok: false, status: 0 };
  const qs = `limit=${PAGE_LIMIT}` + (since !== null ? `&since=${since}` : "");
  let res: Response;
  try {
    res = await fetchImpl(`/api/alerts?${qs}`, { method: "GET", credentials: "same-origin", cache: "no-store" });
  } catch {
    return { ok: false, status: 0 };
  }
  if (!res.ok) return { ok: false, status: res.status };
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { ok: false, status: res.status };
  }
  const b = body as { items?: unknown; cursor?: unknown; more?: unknown } | null;
  if (!b || !Array.isArray(b.items) || !str(b.cursor) || !CURSOR.test(b.cursor) || typeof b.more !== "boolean") return { ok: false, status: res.status };
  const items: AlertCard[] = [];
  for (const r of b.items as Record<string, unknown>[]) {
    if (!r || typeof r !== "object" || !str(r.id) || !CURSOR.test(r.id) || !str(r.title) || !str(r.body) || !str(r.kind)) continue;
    const title = clip(r.title, TITLE_MAX);
    if (!title) continue;
    items.push({ id: r.id, title, body: clip(r.body, BODY_MAX), kind: r.kind, critical: r.importance === "CRITICAL" });
  }
  return { ok: true, items, cursor: b.cursor, more: b.more };
}

export type AlertsPoll = { ok: true; items: AlertCard[]; cursor: string } | { ok: false; status: number };

/**
 * Read everything after `cursor` (oldest first), following `more` up to `maxPages`. If a later page
 * fails, returns what was read so far with the cursor of the last good page, so no alert is skipped.
 */
export async function pollAlerts(cursor: string | null, fetchImpl: FetchLike = fetch, maxPages = POLL_MAX_PAGES): Promise<AlertsPoll> {
  const items: AlertCard[] = [];
  let at = cursor;
  for (let page = 0; page < maxPages; page++) {
    const r = await fetchAlertsPage(at, fetchImpl);
    if (!r.ok) return page === 0 ? r : { ok: true, items, cursor: at! };
    // The log went backwards (store reset): the brain answered as if there were no cursor (last
    // 24 h). Start over from a fresh baseline instead of showing a day of old alerts as new.
    if (page === 0 && at !== null && Number(r.cursor) < Number(at)) return baselineCursor(fetchImpl);
    items.push(...r.items);
    at = r.cursor;
    if (!r.more) break;
  }
  return { ok: true, items, cursor: at! };
}

/**
 * The cursor to start from when the page opens: page through the log (last 24 h without a cursor)
 * and keep only the cursor, so the owner isn't shown a day of old alerts on every page load.
 */
export async function baselineCursor(fetchImpl: FetchLike = fetch): Promise<AlertsPoll> {
  const r = await pollAlerts(null, fetchImpl, BASELINE_MAX_PAGES);
  return r.ok ? { ok: true, items: [], cursor: r.cursor } : r;
}

/** Next card list: newest first, no repeats, nothing the owner dismissed, at most `max`. */
export function mergeAlertCards(prev: AlertCard[], fresh: AlertCard[], dismissed: ReadonlySet<string>, max = MAX_ALERT_CARDS): AlertCard[] {
  const seen = new Set<string>();
  const out: AlertCard[] = [];
  const newestFirst = [...fresh].sort((a, b) => Number(b.id) - Number(a.id));
  for (const c of [...newestFirst, ...prev]) {
    if (seen.has(c.id) || dismissed.has(c.id)) continue;
    seen.add(c.id);
    out.push(c);
  }
  return out.sort((a, b) => Number(b.id) - Number(a.id)).slice(0, max);
}

/**
 * Whether new alerts should show as cards on this page. Hidden only when Web Push will really reach
 * this browser: notifications granted, the brain holds a subscription for this browser's `web`
 * device (with VAPID on), and the browser holds a subscription made with the same VAPID key. A
 * subscription only the browser remembers (signed out and back in, cleared on 404/410, key rotated)
 * keeps the cards showing. The cursor advances either way.
 */
export function showAlertCards(state: { permission: NotificationPermission | null; serverHasSubscription: boolean; browserSubscribed: boolean }): boolean {
  return !(state.permission === "granted" && state.serverHasSubscription && state.browserSubscribed);
}
