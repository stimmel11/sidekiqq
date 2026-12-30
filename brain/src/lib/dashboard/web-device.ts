import { decrypt, encrypt, encryptionKeyFromEnv, sha256 } from "../crypto";
import type { Deps } from "../deps";
import type { DeviceRecord } from "../models";
import { revokeSessionHash, sessionHash, sessionSignedOutSince, type SessionScope } from "../platform/sessions";
import { SESSION_MAX_SECONDS, type SessionInfo } from "./session";

/**
 * One `web` device per signed-in browser (docs/WEBAPP.md §4.2, slice 2c-iii).
 *
 * A dashboard session acts as its own device record (`withPrincipal` in lib/auth.ts), so a
 * browser's hand-offs, push subscription and revoke belong to that browser. Until v2 sessions
 * (accounts A3) the session was a stateless v1 cookie; since v2 the session id (fresh on every
 * sign-in, `SessionInfo.nonce`) identifies the browser the same way: a session-nonce map
 * `<prefix>:dashboard:session-device:<sha256(nonce)>` holds that device's token, AES-256-GCM
 * encrypted with TOKEN_ENCRYPTION_KEY (AAD bound to the nonce hash) and expiring with the session.
 *
 * - First use mints the device (kind "web", named from the User-Agent, e.g. "Chrome on Android")
 *   and claims the map entry with SET NX; a concurrent request that loses the race revokes its own
 *   device and uses the winner's, so one browser never ends up with two devices.
 * - Sign-out (`endWebSession`) revokes the device, clears its push subscription and marks the
 *   nonce ended, so the old cookie can't mint a new device on the API routes. Revoking the device
 *   through `POST /api/devices/:id/revoke` ends the session the same way (`endDeviceSession`),
 *   and also revokes its v2 session record (the index entry keeps the session's hash, `s`).
 * - Each mint also sweeps devices whose session expired, and (once, while its stored token
 *   exists) retires the old shared "Owner web dashboard" device (kind `web`, or legacy kind `phone`).
 * - The owner pages, server actions and owner routes refuse an ended session too (`isSessionEnded`).
 *
 * Nothing here sends anything; approve stays the only executor.
 */

/** Name of the retired shared dashboard device (kept so old records can be recognised and revoked). */
export const DASHBOARD_DEVICE_NAME = "Owner web dashboard";
const LEGACY_STORE_SUFFIX = "dashboard:device-token";

export class SessionEndedError extends Error {
  constructor() {
    super("This dashboard session was signed out");
    this.name = "SessionEndedError";
  }
}

interface IndexEntry {
  exp: string;
  h: string;
  /** `sessionHash` of the v2 session id (entries written before v2 sessions have none). */
  s?: string;
}

function nonceHash(nonce: string) {
  return sha256(`web-session:${nonce}`);
}
function mapKey(deps: Deps, h: string) {
  return `${deps.tenant.prefix}:dashboard:session-device:${h}`;
}
function endedKey(deps: Deps, h: string) {
  return `${deps.tenant.prefix}:dashboard:session-ended:${h}`;
}
/** Set when the session behind a device was ended by revoking that device, for as long as the cookie lasts. */
function deviceEndedKey(deps: Deps, deviceId: string) {
  return `${deps.tenant.prefix}:dashboard:device-session-ended:${deviceId}`;
}
/** The index entry, or null when missing or unusable. */
function parseIndexEntry(raw: string | null): IndexEntry | null {
  if (!raw) return null;
  try {
    const e = JSON.parse(raw) as IndexEntry | null;
    return typeof e?.h === "string" && !Number.isNaN(Date.parse(e.exp)) ? e : null;
  } catch {
    return null;
  }
}
function indexKey(deps: Deps) {
  return `${deps.tenant.prefix}:dashboard:web-sessions`;
}
function aad(h: string) {
  return `web-session-device:${h}`;
}
function ttlSeconds(session: Pick<SessionInfo, "expiresAt">, now: Date) {
  // A minute past expiry so the entry never vanishes while the cookie is still accepted.
  return Math.max(60, Math.ceil((session.expiresAt.getTime() - now.getTime()) / 1000) + 60);
}

/** A short, human label for the browser ("Chrome on Android", "Safari on iPhone"). Never echoes the raw header. */
export function browserLabel(userAgent: string | null | undefined): string {
  const ua = (userAgent ?? "").slice(0, 512);
  const os = /iPhone|iPod/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /CrOS/.test(ua)
          ? "ChromeOS"
          : /Mac OS X|Macintosh/.test(ua)
            ? "Mac"
            : /Windows/.test(ua)
              ? "Windows"
              : /Linux/.test(ua)
                ? "Linux"
                : null;
  const browser = /Edg(A|iOS)?\//.test(ua)
    ? "Edge"
    : /SamsungBrowser\//.test(ua)
      ? "Samsung Internet"
      : /(OPR|Opera)\//.test(ua)
        ? "Opera"
        : /(Firefox|FxiOS)\//.test(ua)
          ? "Firefox"
          : /(Chrome|CriOS|Chromium)\//.test(ua)
            ? "Chrome"
            : /Safari\//.test(ua)
              ? "Safari"
              : null;
  if (browser && os) return `${browser} on ${os}`;
  if (browser) return browser;
  if (os) return `Browser on ${os}`;
  return "Web browser";
}

type Mapped = { state: "none" } | { state: "unreadable" } | { state: "revoked"; id: string } | { state: "ok"; device: DeviceRecord };

async function readMapped(deps: Deps, h: string, key: Buffer): Promise<Mapped> {
  const stored = await deps.kv.get(mapKey(deps, h));
  if (!stored) return { state: "none" };
  let sealed: { id: string; t: string };
  try {
    sealed = JSON.parse(decrypt(stored, key, aad(h))) as { id: string; t: string };
    if (typeof sealed?.id !== "string" || typeof sealed?.t !== "string") return { state: "unreadable" };
  } catch {
    return { state: "unreadable" }; // Key rotated or value corrupt.
  }
  const record = await deps.repos.devices.get(sealed.id);
  if (record?.revoked) return { state: "revoked", id: record.id };
  const device = await deps.repos.devices.findByToken(sealed.t);
  return device?.kind === "web" && device.id === sealed.id ? { state: "ok", device } : { state: "unreadable" };
}

async function revokeWebDevice(deps: Deps, id: string): Promise<void> {
  await deps.repos.devices.revoke(id);
  await deps.webPushSubs.clear(id).catch(() => undefined);
}

/** Revoke devices whose session has expired, and the old shared dashboard device. Best effort. */
async function sweep(deps: Deps, keepId: string, now: Date): Promise<void> {
  const index = await deps.kv.hgetall(indexKey(deps));
  for (const [id, raw] of Object.entries(index)) {
    if (id === keepId) continue;
    let entry: IndexEntry | null = null;
    try {
      entry = JSON.parse(raw) as IndexEntry;
    } catch {
      entry = null;
    }
    if (entry && Date.parse(entry.exp) > now.getTime()) continue;
    await revokeWebDevice(deps, id);
    await deps.kv.hdel(indexKey(deps), id);
  }
  await retireSharedDevice(deps, keepId);
}

/**
 * The shared device every browser used before this slice (kind web), and its kind-phone
 * predecessor from before the web kind existed. Runs only while the shared device's stored token
 * still exists, i.e. once per tenant, so a device paired later under the same name is never touched.
 */
async function retireSharedDevice(deps: Deps, keepId: string): Promise<void> {
  const legacyKey = `${deps.tenant.prefix}:${LEGACY_STORE_SUFFIX}`;
  if (!(await deps.kv.get(legacyKey))) return;
  for (const d of await deps.repos.devices.list()) {
    if (d.id !== keepId && !d.revoked && d.name === DASHBOARD_DEVICE_NAME && (d.kind === "web" || d.kind === "phone")) {
      await revokeWebDevice(deps, d.id);
    }
  }
  await deps.kv.del(legacyKey);
}

/** Revoke every indexed device of one browser (nonce hash `h`), except `exceptId`. */
async function revokeBrowser(deps: Deps, h: string, exceptId?: string): Promise<void> {
  const index = await deps.kv.hgetall(indexKey(deps));
  for (const [id, raw] of Object.entries(index)) {
    if (id === exceptId) continue;
    let entry: IndexEntry | null = null;
    try {
      entry = JSON.parse(raw) as IndexEntry;
    } catch {
      entry = null;
    }
    if (entry?.h !== h) continue;
    await revokeWebDevice(deps, id);
    await deps.kv.hdel(indexKey(deps), id);
  }
}

/**
 * The `web` device of the browser holding this (already verified) session, minting one on first
 * use. Throws SessionEndedError if the session was signed out. `deps` must be the session's own
 * tenant (`sessionTenantDeps`) and `opts.scope` its scope (`sessionScope(session)`; default owner),
 * so a customer's "sign out everywhere" cutoff is the one re-checked after minting.
 */
export async function sessionWebDevice(
  deps: Deps,
  session: SessionInfo,
  userAgent: string | null | undefined,
  opts: { key?: Buffer; now?: Date; scope?: SessionScope } = {},
): Promise<DeviceRecord> {
  const key = opts.key ?? encryptionKeyFromEnv();
  const now = opts.now ?? deps.clock();
  const h = nonceHash(session.nonce);
  if (await deps.kv.get(endedKey(deps, h))) throw new SessionEndedError();
  const existing = await readMapped(deps, h, key);
  if (existing.state === "ok") return existing.device;
  // This browser's device was revoked: that signs the browser out of the API routes.
  if (existing.state === "revoked") throw new SessionEndedError();

  const { device, token } = await deps.repos.devices.create("web", browserLabel(userAgent));
  const ex = ttlSeconds(session, now);
  // Indexed before the map names it: a device in use must always be traceable to its session, or
  // revoking it couldn't sign the browser out (endDeviceSession).
  await deps.kv.hset(indexKey(deps), device.id, JSON.stringify({ exp: session.expiresAt.toISOString(), h, s: sessionHash(session.nonce) } satisfies IndexEntry));
  const sealed = encrypt(JSON.stringify({ id: device.id, t: token }), key, aad(h));
  const claimed = existing.state === "none" ? await deps.kv.set(mapKey(deps, h), sealed, { nx: true, exSeconds: ex }) : false;
  if (!claimed) {
    const winner = existing.state === "none" ? await readMapped(deps, h, key) : existing;
    if (winner.state === "ok" || winner.state === "revoked") {
      // Another request from this browser got there first (or signed it out meanwhile): drop ours.
      await revokeWebDevice(deps, device.id);
      await deps.kv.hdel(indexKey(deps), device.id);
      if (winner.state === "revoked") throw new SessionEndedError();
      return winner.device;
    }
    // The stored entry is unreadable (key rotated or corrupt): replace it.
    await deps.kv.set(mapKey(deps, h), sealed, { exSeconds: ex });
  }
  // Signed out (this browser, or everywhere) while we were minting: don't leave a live device behind.
  // The index entry above is written before this check, so a "sign out everywhere" that this check
  // misses (its cutoff not yet written) reads the entry and revokes the device itself.
  if ((await deps.kv.get(endedKey(deps, h))) || (await sessionSignedOutSince(deps.kv, session.nonce, opts.scope))) {
    await revokeBrowser(deps, h);
    await deps.kv.del(mapKey(deps, h));
    throw new SessionEndedError();
  }
  // After replacing an unreadable entry, this browser's older device(s) can't be reached any more.
  if (!claimed) await revokeBrowser(deps, h, device.id);
  try {
    await sweep(deps, device.id, now);
  } catch (err) {
    console.error("[dashboard] web device sweep failed", err instanceof Error ? err.message : "unknown error");
  }
  return device;
}

/** The current browser's `web` device id, without minting one (null if none yet or unreadable). */
export async function findSessionWebDeviceId(deps: Deps, session: SessionInfo, key: Buffer = encryptionKeyFromEnv()): Promise<string | null> {
  const m = await readMapped(deps, nonceHash(session.nonce), key);
  return m.state === "ok" ? m.device.id : null;
}

/**
 * Sign-out for this browser: mark the session ended (until it would have expired), revoke its
 * `web` device and clear its push subscription. Safe to call when no device was minted.
 */
export async function endWebSession(deps: Deps, session: SessionInfo, opts: { key?: Buffer; now?: Date } = {}): Promise<void> {
  const now = opts.now ?? deps.clock();
  const h = nonceHash(session.nonce);
  await deps.kv.set(endedKey(deps, h), "1", { exSeconds: ttlSeconds(session, now) });
  let key: Buffer | null = opts.key ?? null;
  if (!key) {
    try {
      key = encryptionKeyFromEnv();
    } catch {
      key = null; // No TOKEN_ENCRYPTION_KEY: no device could have been minted.
    }
  }
  if (key) {
    const m = await readMapped(deps, h, key);
    const id = m.state === "ok" ? m.device.id : m.state === "revoked" ? m.id : null;
    if (id) {
      await revokeWebDevice(deps, id);
      await deps.kv.hdel(indexKey(deps), id);
    }
  }
  await revokeBrowser(deps, h);
  await deps.kv.del(mapKey(deps, h));
}

/**
 * The owner revoked this `web` device (a lost browser): end the dashboard session behind it, as
 * sign-out on that browser would, so its cookie stops working on pages and server actions too and
 * not only on the API routes. True when that session is known to be over (ended now, ended earlier,
 * or expired); false when the index doesn't say which session the device belongs to.
 */
export async function endDeviceSession(deps: Deps, device: Pick<DeviceRecord, "id" | "createdAt">, opts: { now?: Date } = {}): Promise<boolean> {
  const now = opts.now ?? deps.clock();
  const entry = parseIndexEntry(await deps.kv.hget(indexKey(deps), device.id));
  if (!entry) {
    if ((await deps.kv.get(deviceEndedKey(deps, device.id))) !== null) return true;
    // A device is minted after its sign-in, so past a full session lifetime the cookie has expired.
    return Date.parse(device.createdAt) + SESSION_MAX_SECONDS * 1000 < now.getTime();
  }
  const ex = ttlSeconds({ expiresAt: new Date(entry.exp) }, now);
  await deps.kv.set(endedKey(deps, entry.h), "1", { exSeconds: ex });
  // Before the index entry goes (revokeBrowser), so a repeated call still knows the session is over.
  await deps.kv.set(deviceEndedKey(deps, device.id), "1", { exSeconds: ex });
  if (entry.s) await revokeSessionHash(deps.kv, entry.s);
  await revokeBrowser(deps, entry.h);
  await deps.kv.del(mapKey(deps, entry.h));
  return true;
}

/**
 * "Sign out everywhere" for this tenant's browsers: end every indexed browser session (ended
 * markers, so the cookies can't mint a new device), revoke its `web` device and push subscription,
 * then revoke any `web` device the index lost track of. Paired native devices are not touched.
 * Returns how many `web` devices were revoked. Store errors propagate; the session cutoff
 * (lib/platform/sessions.ts) has already refused the cookies by the time this runs.
 */
export async function endAllWebSessions(deps: Deps, opts: { now?: Date } = {}): Promise<{ revoked: number; failed: number }> {
  const now = opts.now ?? deps.clock();
  const done = new Set<string>();
  let failed = 0;
  let index: Record<string, string> = {};
  try {
    index = await deps.kv.hgetall(indexKey(deps));
  } catch (err) {
    failed++;
    console.error("[dashboard] web session index unreadable", err instanceof Error ? err.message : "unknown error");
  }
  for (const [id, raw] of Object.entries(index)) {
    // One device's store error never stops the rest.
    try {
      const entry = parseIndexEntry(raw);
      if (entry) {
        const ex = ttlSeconds({ expiresAt: new Date(entry.exp) }, now);
        await deps.kv.set(endedKey(deps, entry.h), "1", { exSeconds: ex });
        await deps.kv.set(deviceEndedKey(deps, id), "1", { exSeconds: ex });
        if (entry.s && /^[0-9a-f]{64}$/.test(entry.s)) await revokeSessionHash(deps.kv, entry.s);
        await deps.kv.del(mapKey(deps, entry.h));
      }
      await revokeWebDevice(deps, id);
      await deps.kv.hdel(indexKey(deps), id);
      done.add(id);
    } catch (err) {
      failed++;
      console.error("[dashboard] web device not revoked", err instanceof Error ? err.message : "unknown error");
    }
  }
  // Any `web` device the index lost track of.
  let devices: DeviceRecord[] = [];
  try {
    devices = await deps.repos.devices.list();
  } catch (err) {
    failed++;
    console.error("[dashboard] device list unreadable", err instanceof Error ? err.message : "unknown error");
  }
  for (const d of devices) {
    if (d.kind !== "web" || d.revoked || done.has(d.id)) continue;
    try {
      await revokeWebDevice(deps, d.id);
      done.add(d.id);
    } catch (err) {
      failed++;
      console.error("[dashboard] web device not revoked", err instanceof Error ? err.message : "unknown error");
    }
  }
  return { revoked: done.size, failed };
}

/**
 * The ended-marker handle for a session: safe to store (it can't be turned back into a cookie),
 * for a later request that can't carry the cookie (Google sign-in linking) to check
 * `isSessionEndedByMarker`.
 */
export function sessionEndedMarker(session: SessionInfo): string {
  return nonceHash(session.nonce);
}

/** `isSessionEnded` by `sessionEndedMarker`. Fails closed (true) on a store error or a malformed handle. */
export async function isSessionEndedByMarker(deps: Deps, marker: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(marker)) return true;
  try {
    return (await deps.kv.get(endedKey(deps, marker))) !== null;
  } catch {
    return true;
  }
}

/** True when this browser signed out; fails closed (true) if the store errors. */
export async function isSessionEnded(deps: Deps, session: SessionInfo): Promise<boolean> {
  try {
    return (await deps.kv.get(endedKey(deps, nonceHash(session.nonce)))) !== null;
  } catch {
    return true;
  }
}

/**
 * For owner pages, server actions and owner routes (which take no deps): false if this session
 * was signed out. With no data store configured no session can have been ended, so it is true.
 */
export async function sessionNotEnded(getDeps: () => Deps, session: SessionInfo): Promise<boolean> {
  let deps: Deps;
  try {
    deps = getDeps();
  } catch {
    return true;
  }
  return !(await isSessionEnded(deps, session));
}
