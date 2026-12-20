import { z } from "zod";
import type { KV } from "../kv";
import { sha256 } from "../crypto";
import {
  newSessionId,
  SESSION_IDLE_SECONDS,
  SESSION_MAX_SECONDS,
  sessionIdFromToken,
  signSessionId,
  type SessionInfo,
} from "../dashboard/session";
import { globalKey } from "./keys";

/**
 * Server-side web sessions (docs/WEBAPP.md §4.1; accounts slice A3, v2 sessions).
 *
 *   g:sess:<sha256(sessionId)>          → { v, role, tenantId, createdAt, idleExpiresAt, absoluteExpiresAt }, TTL = idle expiry
 *   g:sess:revoked:<sha256(sessionId)>  → "1" for longer than any session can live
 *
 * The cookie (`v2.<sessionId>.<sig>`, lib/dashboard/session.ts) only names the session; this
 * record is the session. A session ends after SESSION_IDLE_SECONDS without use (each use slides
 * the idle expiry forward, at most once per SLIDE_EVERY_SECONDS so reads stay cheap) and never
 * outlives SESSION_MAX_SECONDS from sign-in. The cookie's own expiry is that absolute cap, so the
 * browser keeps it while the record decides.
 *
 * Revoking writes the revoked marker first, then deletes the record. Sliding re-writes the record,
 * so a slide racing a revoke could bring the record back; the marker (never re-written by a slide)
 * still refuses it. Every read checks both, and any store error refuses the session (fails closed).
 *
 * Sessions are owner-only (`role: "owner"`) until Google sign-in; `tenantId` is the owner tenant's
 * id when its record could be ensured at sign-in, else null. Readers must still resolve the tenant
 * themselves (`ownerTenantDeps`); the field is for Google sign-in, which adds customer sessions.
 */

/** A used session's idle expiry moves forward once this much of it has passed. */
export const SLIDE_EVERY_SECONDS = 24 * 60 * 60;
const CLOCK_SKEW_MS = 5 * 60 * 1000;

const RecordSchema = z.object({
  v: z.literal(2),
  role: z.literal("owner"),
  tenantId: z.string().min(1).max(64).nullable(),
  createdAt: z.iso.datetime(),
  idleExpiresAt: z.iso.datetime(),
  absoluteExpiresAt: z.iso.datetime(),
});
export type SessionRecord = z.infer<typeof RecordSchema>;

export interface LoadedSession extends SessionInfo {
  role: SessionRecord["role"];
  tenantId: string | null;
  idleExpiresAt: Date;
}

/** The hash a session's keys are built from; safe to store elsewhere (it can't be turned back into a cookie). */
export function sessionHash(id: string): string {
  return sha256(id);
}
function recordKey(id: string): string {
  return globalKey("sess", sessionHash(id));
}
function revokedKey(id: string): string {
  return globalKey("sess", "revoked", sessionHash(id));
}
function secondsUntil(t: number, now: Date): number {
  return Math.max(60, Math.ceil((t - now.getTime()) / 1000) + 60);
}

/** Create a session record and return the cookie value to set. Throws if the store fails (no cookie without a record). */
export async function issueSession(
  kv: KV,
  secret: string,
  opts: { role?: "owner"; tenantId?: string | null; now?: Date } = {},
): Promise<{ value: string; session: LoadedSession }> {
  const now = opts.now ?? new Date();
  const id = newSessionId();
  const value = await signSessionId(secret, id);
  const absolute = new Date(now.getTime() + SESSION_MAX_SECONDS * 1000);
  const idle = new Date(Math.min(now.getTime() + SESSION_IDLE_SECONDS * 1000, absolute.getTime()));
  const record: SessionRecord = {
    v: 2,
    role: opts.role ?? "owner",
    tenantId: opts.tenantId ?? null,
    createdAt: now.toISOString(),
    idleExpiresAt: idle.toISOString(),
    absoluteExpiresAt: absolute.toISOString(),
  };
  const created = await kv.set(recordKey(id), JSON.stringify(record), { nx: true, exSeconds: secondsUntil(idle.getTime(), now) });
  if (!created) throw new Error("session id collision");
  return { value, session: toLoaded(id, record) };
}

function toLoaded(id: string, r: SessionRecord): LoadedSession {
  return { nonce: id, expiresAt: new Date(r.absoluteExpiresAt), role: r.role, tenantId: r.tenantId, idleExpiresAt: new Date(r.idleExpiresAt) };
}

/**
 * The session a cookie names, if its signature verifies, its record exists and is well formed,
 * it is within both expiries and it was not revoked. Slides the idle expiry on use (best effort).
 * Never throws: an unreadable store refuses the session.
 */
export async function loadSession(kv: KV, value: string | null | undefined, secret: string | null, now: Date = new Date()): Promise<LoadedSession | null> {
  const id = await sessionIdFromToken(value, secret);
  if (!id) return null;
  let record: SessionRecord;
  try {
    const raw = await kv.get(recordKey(id));
    if (!raw) return null;
    const parsed = RecordSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    record = parsed.data;
    if ((await kv.get(revokedKey(id))) !== null) return null;
  } catch {
    return null;
  }
  const t = now.getTime();
  const idle = Date.parse(record.idleExpiresAt);
  const absolute = Date.parse(record.absoluteExpiresAt);
  const created = Date.parse(record.createdAt);
  if (t >= idle || t >= absolute) return null;
  // Never accept a record claiming more than we ever issue (CLOCK_SKEW_MS: another instance's clock may run ahead).
  if (absolute - created > SESSION_MAX_SECONDS * 1000 || idle > absolute || idle - t > SESSION_IDLE_SECONDS * 1000 + CLOCK_SKEW_MS) return null;
  if (idle - t < (SESSION_IDLE_SECONDS - SLIDE_EVERY_SECONDS) * 1000) {
    const nextIdle = Math.min(t + SESSION_IDLE_SECONDS * 1000, absolute);
    if (nextIdle > idle) {
      const slid: SessionRecord = { ...record, idleExpiresAt: new Date(nextIdle).toISOString() };
      try {
        await kv.set(recordKey(id), JSON.stringify(slid), { exSeconds: secondsUntil(nextIdle, now) });
        record = slid;
      } catch (err) {
        console.error("[session] slide failed", err instanceof Error ? err.message : "unknown error");
      }
    }
  }
  return toLoaded(id, record);
}

/** End one session by id (sign-out). The marker goes first. */
export async function revokeSessionId(kv: KV, id: string): Promise<void> {
  await revokeSessionHash(kv, sessionHash(id));
}

/** End one session by its `sessionHash` (a signed-in browser's `web` device was revoked). */
export async function revokeSessionHash(kv: KV, hash: string): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("invalid session hash");
  await kv.set(globalKey("sess", "revoked", hash), "1", { exSeconds: SESSION_MAX_SECONDS + 60 });
  await kv.del(globalKey("sess", hash));
}

/** End the session a cookie names (signature checked; a missing record is fine). True if the cookie named one. */
export async function revokeSessionCookie(kv: KV, value: string | null | undefined, secret: string | null): Promise<boolean> {
  const id = await sessionIdFromToken(value, secret);
  if (!id) return false;
  await revokeSessionId(kv, id);
  return true;
}
