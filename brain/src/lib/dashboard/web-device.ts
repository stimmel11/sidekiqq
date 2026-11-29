import { decrypt, encrypt, encryptionKeyFromEnv, sha256 } from "../crypto";
import type { Deps } from "../deps";
import type { DeviceRecord } from "../models";
import type { SessionInfo } from "./session";

/**
 * One `web` device per signed-in browser (docs/WEBAPP.md §4.2, slice 2c-iii).
 *
 * A dashboard session acts as its own device record (`withPrincipal` in lib/auth.ts), so a
 * browser's hand-offs, push subscription and revoke belong to that browser. Until v2 sessions
 * (accounts A3) the session is today's stateless v1 cookie, and its signed nonce (fresh on every
 * sign-in) identifies the browser: a session-nonce map
 * `<prefix>:dashboard:session-device:<sha256(nonce)>` holds that device's token, AES-256-GCM
 * encrypted with TOKEN_ENCRYPTION_KEY (AAD bound to the nonce hash) and expiring with the session.
 *
 * - First use mints the device (kind "web", named from the User-Agent, e.g. "Chrome on Android")
 *   and claims the map entry with SET NX; a concurrent request that loses the race revokes its own
 *   device and uses the winner's, so one browser never ends up with two devices.
 * - Sign-out (`endWebSession`) revokes the device, clears its push subscription and marks the
 *   nonce ended, so the old cookie can't mint a new device on the API routes. Revoking the device
 *   any other way has the same effect on the API routes (401 for that browser until it signs in again).
 * - Each mint also sweeps devices whose session expired, and retires the old shared
 *   "Owner web dashboard" device (kind `web`, or legacy kind `phone`) that every browser used to share.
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
function indexKey(deps: Deps) {
  return `${deps.tenant.prefix}:dashboard:web-sessions`;
}
function aad(h: string) {
  return `web-session-device:${h}`;
}
function ttlSeconds(session: SessionInfo, now: Date) {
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
  // The shared device every browser used before this slice (kind web), and its kind-phone
  // predecessor from before the web kind existed. Only this module ever named a device this way,
  // and pairing can't create one without a code.
  for (const d of await deps.repos.devices.list()) {
    if (d.id !== keepId && !d.revoked && d.name === DASHBOARD_DEVICE_NAME && (d.kind === "web" || d.kind === "phone")) {
      await revokeWebDevice(deps, d.id);
    }
  }
  await deps.kv.del(`${deps.tenant.prefix}:${LEGACY_STORE_SUFFIX}`);
}

/**
 * The `web` device of the browser holding this (already verified) session, minting one on first
 * use. Throws SessionEndedError if the session was signed out.
 */
export async function sessionWebDevice(
  deps: Deps,
  session: SessionInfo,
  userAgent: string | null | undefined,
  opts: { key?: Buffer; now?: Date } = {},
): Promise<DeviceRecord> {
  const key = opts.key ?? encryptionKeyFromEnv();
  const now = opts.now ?? new Date();
  const h = nonceHash(session.nonce);
  if (await deps.kv.get(endedKey(deps, h))) throw new SessionEndedError();
  const existing = await readMapped(deps, h, key);
  if (existing.state === "ok") return existing.device;
  // This browser's device was revoked: that signs the browser out of the API routes.
  if (existing.state === "revoked") throw new SessionEndedError();

  const { device, token } = await deps.repos.devices.create("web", browserLabel(userAgent));
  const ex = ttlSeconds(session, now);
  const sealed = encrypt(JSON.stringify({ id: device.id, t: token }), key, aad(h));
  const claimed = existing.state === "none" ? await deps.kv.set(mapKey(deps, h), sealed, { nx: true, exSeconds: ex }) : false;
  if (!claimed) {
    const winner = existing.state === "none" ? await readMapped(deps, h, key) : existing;
    if (winner.state === "ok" || winner.state === "revoked") {
      // Another request from this browser got there first (or signed it out meanwhile): drop ours.
      await revokeWebDevice(deps, device.id);
      if (winner.state === "revoked") throw new SessionEndedError();
      return winner.device;
    }
    // The stored entry is unreadable (key rotated or corrupt): replace it.
    await deps.kv.set(mapKey(deps, h), sealed, { exSeconds: ex });
  }
  await deps.kv.hset(indexKey(deps), device.id, JSON.stringify({ exp: session.expiresAt.toISOString(), h } satisfies IndexEntry));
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
  const now = opts.now ?? new Date();
  const h = nonceHash(session.nonce);
  await deps.kv.set(endedKey(deps, h), "1", { exSeconds: ttlSeconds(session, now) });
  let id: string | null = null;
  try {
    const m = await readMapped(deps, h, opts.key ?? encryptionKeyFromEnv());
    id = m.state === "ok" ? m.device.id : m.state === "revoked" ? m.id : null;
  } catch {
    id = null; // No TOKEN_ENCRYPTION_KEY: nothing could have been minted.
  }
  if (id) {
    await revokeWebDevice(deps, id);
    await deps.kv.hdel(indexKey(deps), id);
  }
  await deps.kv.del(mapKey(deps, h));
}
