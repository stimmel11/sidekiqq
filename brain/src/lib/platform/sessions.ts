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
import { globalKey, isTenantId } from "./keys";

/**
 * Server-side web sessions (docs/WEBAPP.md §4.1; accounts slice A3, v2 sessions).
 *
 *   g:sess:<sha256(sessionId)>          → { v, role, tenantId, createdAt, idleExpiresAt, absoluteExpiresAt }, TTL = idle expiry
 *   g:sess:revoked:<sha256(sessionId)>  → "1" for longer than any session can live
 *   g:sess:index:owner                  → hash: sha256(sessionId) → absoluteExpiresAt (every owner session issued since this index existed)
 *   g:sess:cutoff:owner                 → ISO time: owner sessions created at or before it are refused ("Sign out everywhere")
 *   g:sess:index:customer:<tenantId>    → the same index, for one customer tenant's sessions
 *   g:sess:cutoff:customer:<tenantId>   → the same cutoff, for one customer tenant (never touches the owner's or another tenant's)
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
 * "Sign out everywhere" (`revokeAllSessions`) writes the cutoff first, then revokes every indexed
 * session one by one. The cutoff alone already refuses every older session, including ones issued
 * before the index existed or whose index write failed; the per-session revokes clean up records
 * and make the refusal independent of the cutoff's TTL. The cutoff lives as long as a session can,
 * so by the time it expires every session it covers has hit the 90-day cap.
 *
 * Roles: `owner` sessions carry the owner tenant's id when its record could be ensured at sign-in,
 * else null; readers still resolve the tenant themselves (`ownerTenantDeps`). `customer` sessions
 * (accounts A3, customer sessions slice 1) always name their tenant (a valid `t_…` id) and are
 * scoped to it: their index and cutoff are per tenant. Nothing issues customer sessions yet
 * (customer sign-up comes next). Pages, server actions, owner routes and Google linking accept owner
 * sessions only (`isOwnerSession`); `withPrincipal` and the session pair-code route (customer session
 * readers slice 1) route a customer session to its own active customer tenant (`sessionTenantDeps`
 * in lib/tenancy.ts), never the owner's.
 */

/** A used session's idle expiry moves forward once this much of it has passed. */
export const SLIDE_EVERY_SECONDS = 24 * 60 * 60;
const CLOCK_SKEW_MS = 5 * 60 * 1000;

const Times = {
  v: z.literal(2),
  createdAt: z.iso.datetime(),
  idleExpiresAt: z.iso.datetime(),
  absoluteExpiresAt: z.iso.datetime(),
};
const RecordSchema = z.discriminatedUnion("role", [
  z.object({ ...Times, role: z.literal("owner"), tenantId: z.string().min(1).max(64).nullable() }),
  z.object({ ...Times, role: z.literal("customer"), tenantId: z.string().refine(isTenantId, "invalid tenant id") }),
]);
export type SessionRecord = z.infer<typeof RecordSchema>;
export type SessionRole = SessionRecord["role"];

export type LoadedSession = SessionInfo & { idleExpiresAt: Date } & (
    | { role: "owner"; tenantId: string | null }
    | { role: "customer"; tenantId: string }
  );

/** True only for an owner session. Every reader that hands out the owner tenant's data must check this. */
export function isOwnerSession<T extends { role: SessionRole }>(s: T | null | undefined): s is T & { role: "owner" } {
  return s?.role === "owner";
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
/** Which sign-ins "sign out everywhere" covers: the owner's, or one customer tenant's. */
export type SessionScope = { role: "owner" } | { role: "customer"; tenantId: string };
/** The scope a session record belongs to. */
export function sessionScope(r: { role: SessionRole; tenantId: string | null }): SessionScope {
  if (r.role === "customer") {
    if (!isTenantId(r.tenantId)) throw new Error("customer session without a valid tenant id");
    return { role: "customer", tenantId: r.tenantId };
  }
  return { role: "owner" };
}
function scopeParts(scope: SessionScope): string[] {
  if (scope.role === "owner") return ["owner"];
  // Never build a key from an unchecked id (it would also let one tenant's id reach another's key).
  if (!isTenantId(scope.tenantId)) throw new Error("invalid tenant id");
  return ["customer", scope.tenantId];
}
function indexKey(scope: SessionScope): string {
  return globalKey("sess", "index", ...scopeParts(scope));
}
function cutoffKey(scope: SessionScope): string {
  return globalKey("sess", "cutoff", ...scopeParts(scope));
}
/** Created at or before a readable cutoff, or the cutoff is unreadable (fails closed). */
function coveredByCutoff(cutoff: string | null, createdAt: string): boolean {
  if (cutoff === null) return false;
  const c = Date.parse(cutoff);
  return Number.isNaN(c) || Date.parse(createdAt) <= c;
}
function secondsUntil(t: number, now: Date): number {
  return Math.max(60, Math.ceil((t - now.getTime()) / 1000) + 60);
}

/** Create a session record and return the cookie value to set. Throws if the store fails (no cookie without a record). */
export async function issueSession(
  kv: KV,
  secret: string,
  opts: { role?: "owner"; tenantId?: string | null; now: Date } | { role: "customer"; tenantId: string; now: Date },
): Promise<{ value: string; session: LoadedSession }> {
  const now = opts.now;
  // Checked before anything is written: a customer session always names a valid tenant.
  if (opts.role === "customer" && !isTenantId(opts.tenantId)) throw new Error("customer session needs a valid tenant id");
  const id = newSessionId();
  const value = await signSessionId(secret, id);
  const absolute = new Date(now.getTime() + SESSION_MAX_SECONDS * 1000);
  const idle = new Date(Math.min(now.getTime() + SESSION_IDLE_SECONDS * 1000, absolute.getTime()));
  const times = { v: 2 as const, createdAt: now.toISOString(), idleExpiresAt: idle.toISOString(), absoluteExpiresAt: absolute.toISOString() };
  const record: SessionRecord =
    opts.role === "customer" ? { ...times, role: "customer", tenantId: opts.tenantId } : { ...times, role: "owner", tenantId: opts.tenantId ?? null };
  const created = await kv.set(recordKey(id), JSON.stringify(record), { nx: true, exSeconds: secondsUntil(idle.getTime(), now) });
  if (!created) throw new Error("session id collision");
  await indexSession(kv, sessionScope(record), sessionHash(id), absolute, now);
  return { value, session: toLoaded(id, record) };
}

/**
 * Best effort: a session the index misses is still refused by the cutoff. Drops entries past their
 * absolute expiry while it is there, so the index stays as small as the live sign-ins.
 */
async function indexSession(kv: KV, scope: SessionScope, hash: string, absolute: Date, now: Date): Promise<void> {
  try {
    await kv.hset(indexKey(scope), hash, absolute.toISOString());
    const all = await kv.hgetall(indexKey(scope));
    for (const [h, exp] of Object.entries(all)) {
      const t = Date.parse(exp);
      if (h !== hash && (Number.isNaN(t) || t <= now.getTime())) await kv.hdel(indexKey(scope), h);
    }
  } catch (err) {
    console.error("[session] index write failed", err instanceof Error ? err.message : "unknown error");
  }
}

function toLoaded(id: string, r: SessionRecord): LoadedSession {
  const base = { nonce: id, expiresAt: new Date(r.absoluteExpiresAt), idleExpiresAt: new Date(r.idleExpiresAt) };
  return r.role === "customer" ? { ...base, role: "customer", tenantId: r.tenantId } : { ...base, role: "owner", tenantId: r.tenantId };
}

/**
 * The session a cookie names, if its signature verifies, its record exists and is well formed,
 * it is within both expiries and it was not revoked. Slides the idle expiry on use (best effort).
 * Never throws: an unreadable store refuses the session.
 */
export async function loadSession(kv: KV, value: string | null | undefined, secret: string | null, now: Date): Promise<LoadedSession | null> {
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
    // An unreadable cutoff refuses everything in its scope (fails closed). Every new sign-in is refused
    // too, so recovery is by hand: delete that g:sess:cutoff:… key (it also expires after the 90-day cap).
    if (coveredByCutoff(await kv.get(cutoffKey(sessionScope(record))), record.createdAt)) return null;
  } catch {
    return null;
  }
  const t = now.getTime();
  const idle = Date.parse(record.idleExpiresAt);
  const absolute = Date.parse(record.absoluteExpiresAt);
  const created = Date.parse(record.createdAt);
  if (t >= idle || t >= absolute) return null;
  // Never accept a record claiming more than we ever issue (CLOCK_SKEW_MS: another instance's clock may run ahead).
  if (absolute - created > SESSION_MAX_SECONDS * 1000 || idle > absolute || created - t > CLOCK_SKEW_MS || idle - t > SESSION_IDLE_SECONDS * 1000 + CLOCK_SKEW_MS) return null;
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

/**
 * Whether the session with this `sessionHash` is still live: record present and well formed,
 * within both expiries, not revoked, not covered by its scope's cutoff. Read-only (never slides).
 * For a request that can't carry the cookie but was started by that session (Google sign-in
 * linking: Google's redirect is cross-site, so the SameSite=Strict cookie isn't sent). Returns
 * the record's role and tenant, or null. Never throws: a store error is null (fails closed).
 */
export async function liveSessionByHash(kv: KV, hash: string, now: Date): Promise<{ role: SessionRole; tenantId: string | null } | null> {
  if (!/^[0-9a-f]{64}$/.test(hash)) return null;
  try {
    const raw = await kv.get(globalKey("sess", hash));
    if (!raw) return null;
    const parsed = RecordSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    const record = parsed.data;
    if ((await kv.get(globalKey("sess", "revoked", hash))) !== null) return null;
    if (coveredByCutoff(await kv.get(cutoffKey(sessionScope(record))), record.createdAt)) return null;
    const t = now.getTime();
    const idle = Date.parse(record.idleExpiresAt);
    const absolute = Date.parse(record.absoluteExpiresAt);
    const created = Date.parse(record.createdAt);
    if (t >= idle || t >= absolute) return null;
    if (absolute - created > SESSION_MAX_SECONDS * 1000 || idle > absolute || created - t > CLOCK_SKEW_MS || idle - t > SESSION_IDLE_SECONDS * 1000 + CLOCK_SKEW_MS) return null;
    return { role: record.role, tenantId: record.tenantId };
  } catch {
    return null;
  }
}

/**
 * The scope a stored session record names, whether or not it is still live (revoked marker and
 * cutoff are not checked): for sign-out, to find the tenant whose browser state must be cleaned up.
 * Null when the record is gone, malformed or unreadable.
 */
export async function storedSessionScope(kv: KV, id: string): Promise<SessionScope | null> {
  try {
    const raw = await kv.get(recordKey(id));
    const parsed = raw ? RecordSchema.safeParse(JSON.parse(raw)) : null;
    return parsed?.success ? sessionScope(parsed.data) : null;
  } catch {
    return null;
  }
}

/** End one session by id (sign-out). The marker goes first. */
export async function revokeSessionId(kv: KV, id: string): Promise<void> {
  await revokeSessionHash(kv, sessionHash(id));
}

/** End one session by its `sessionHash` (a signed-in browser's `web` device was revoked). */
export async function revokeSessionHash(kv: KV, hash: string, hint?: SessionScope): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("invalid session hash");
  // Which index the entry lives in comes from the record, read before it is deleted. Best effort:
  // an unreadable record (or one already gone) falls back to `hint` (the index being swept), else the owner index.
  let scope: SessionScope = hint ?? { role: "owner" };
  try {
    const raw = await kv.get(globalKey("sess", hash));
    const parsed = raw ? RecordSchema.safeParse(JSON.parse(raw)) : null;
    if (parsed?.success) scope = sessionScope(parsed.data);
  } catch {
    // Keep the owner index.
  }
  await kv.set(globalKey("sess", "revoked", hash), "1", { exSeconds: SESSION_MAX_SECONDS + 60 });
  await kv.del(globalKey("sess", hash));
  try {
    await kv.hdel(indexKey(scope), hash);
  } catch {
    // The entry is harmless: revoking a revoked session again is a no-op, and it ages out at its cap.
  }
}

/**
 * For a request that loaded its session before a sign-out landed (a browser minting its `web`
 * device): true when that session has since been revoked or is covered by its scope's cutoff.
 * The scope is the loaded session's (`scope`, default owner); a record that names another scope
 * counts as signed out. A missing record counts only once that scope's cutoff exists. Fails
 * closed: a store error returns true.
 */
export async function sessionSignedOutSince(kv: KV, id: string, scope: SessionScope = { role: "owner" }): Promise<boolean> {
  try {
    if ((await kv.get(revokedKey(id))) !== null) return true;
    const cutoff = await kv.get(cutoffKey(scope));
    const raw = await kv.get(recordKey(id));
    if (raw !== null) {
      const parsed = RecordSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return true;
      const own = sessionScope(parsed.data);
      if (own.role !== scope.role || (own.role === "customer" && scope.role === "customer" && own.tenantId !== scope.tenantId)) return true;
      return coveredByCutoff(cutoff, parsed.data.createdAt);
    }
    return cutoff !== null;
  } catch {
    return true;
  }
}

/**
 * "Sign out everywhere": refuse every session in `scope` created up to `now`, then revoke each
 * indexed one. Throws only if the cutoff can't be written (then nothing was signed out). Returns
 * how many indexed sessions were revoked; one that fails to revoke is still refused by the cutoff.
 */
export async function revokeAllSessions(kv: KV, scope: SessionScope, now: Date): Promise<number> {
  // Never move the cutoff backwards (two runs on instances with skewed clocks). A corrupt value is replaced.
  const previous = Date.parse((await kv.get(cutoffKey(scope))) ?? "");
  const cutoff = Number.isNaN(previous) ? now.getTime() : Math.max(previous, now.getTime());
  await kv.set(cutoffKey(scope), new Date(cutoff).toISOString(), { exSeconds: SESSION_MAX_SECONDS + Math.ceil(CLOCK_SKEW_MS / 1000) + 60 });
  let index: Record<string, string> = {};
  try {
    index = await kv.hgetall(indexKey(scope));
  } catch (err) {
    console.error("[session] index unreadable during sign-out everywhere", err instanceof Error ? err.message : "unknown error");
  }
  let revoked = 0;
  for (const hash of Object.keys(index)) {
    try {
      if (/^[0-9a-f]{64}$/.test(hash)) {
        await revokeSessionHash(kv, hash, scope);
        revoked++;
      } else {
        await kv.hdel(indexKey(scope), hash);
      }
    } catch (err) {
      console.error("[session] revoke failed during sign-out everywhere", err instanceof Error ? err.message : "unknown error");
    }
  }
  return revoked;
}

/** End the session a cookie names (signature checked; a missing record is fine). True if the cookie named one. */
export async function revokeSessionCookie(kv: KV, value: string | null | undefined, secret: string | null): Promise<boolean> {
  const id = await sessionIdFromToken(value, secret);
  if (!id) return false;
  await revokeSessionId(kv, id);
  return true;
}
