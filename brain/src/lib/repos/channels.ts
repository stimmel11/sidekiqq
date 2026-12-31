import type { KV } from "../kv";
import { sha256 } from "../crypto";
import { newId } from "../util";
import {
  ChannelMessageSchema,
  ChannelSchema,
  ChannelThreadSchema,
  type Channel,
  type ChannelKind,
  type ChannelMessage,
  type ChannelSource,
  type ChannelThread,
  type ReplyVia,
} from "../channels/records";
import { Collection } from "./collection";

/** Per-thread cap on stored messages; the oldest go first (docs/CHANNELS.md §7). */
export const THREAD_MESSAGE_CAP = 500;
/** Per-tenant cap on stored messages; the oldest threads' oldest messages go first. */
export const TENANT_MESSAGE_CAP = 50_000;
/** Raw message text is kept this long, then deleted. */
export const MESSAGE_RETENTION_DAYS = 90;
/** Dedupe keys outlive a phone's retry window by a wide margin. */
export const DEDUPE_TTL_SECONDS = 30 * 24 * 3600;
/** One ingest call at a time per tenant; a crashed call frees the lock after this. */
export const INGEST_LOCK_SECONDS = 60;

export interface ChannelLimits {
  threadCap: number;
  tenantCap: number;
  retentionDays: number;
}

/**
 * Channel, thread and message records for one tenant (docs/CHANNELS.md §2). Keys, all under the
 * tenant prefix `P`:
 * - `P:chan` (hash id → Channel), `P:thr` (hash id → ChannelThread)
 * - `P:thrkey:<key>` → thread id (SET NX, so two calls can't create the same thread twice)
 * - `P:msg:<threadId>` (hash id → ChannelMessage). The design names a sorted set; the KV surface has
 *   none, and a thread holds at most THREAD_MESSAGE_CAP rows, so a hash sorted in process is enough.
 * - `P:msgdedupe:<dedupeKey>` (TTL DEDUPE_TTL_SECONDS)
 * - `P:lock:msg-ingest` (TTL INGEST_LOCK_SECONDS)
 * Retention runs when a thread is written (`trimThread`); a sweep for threads that went quiet is a
 * follow-up (PROGRESS.md). `purgeThread` deletes a thread's stored data for "delete what was
 * collected". Nothing here sends anything.
 */
export class ChannelsRepo {
  private readonly channels: Collection<Channel>;
  private readonly threads: Collection<ChannelThread>;
  readonly limits: ChannelLimits;

  constructor(
    private readonly kv: KV,
    private readonly prefix: string,
    private readonly clock: () => Date = () => new Date(),
    limits: Partial<ChannelLimits> = {},
  ) {
    this.channels = new Collection(kv, prefix, "chan", ChannelSchema);
    this.threads = new Collection(kv, prefix, "thr", ChannelThreadSchema);
    this.limits = { threadCap: THREAD_MESSAGE_CAP, tenantCap: TENANT_MESSAGE_CAP, retentionDays: MESSAGE_RETENTION_DAYS, ...limits };
  }

  private messagesOf(threadId: string) {
    return new Collection<ChannelMessage>(this.kv, this.prefix, `msg:${threadId}`, ChannelMessageSchema);
  }

  // --- ingest lock -----------------------------------------------------------------------------

  /** A random token when the lock was taken, else null (another ingest call is running). */
  async lockIngest(): Promise<string | null> {
    const token = newId("lk");
    return (await this.kv.set(`${this.prefix}:lock:msg-ingest`, token, { nx: true, exSeconds: INGEST_LOCK_SECONDS })) ? token : null;
  }

  /** Releases the lock only if it is still ours (a slow call must not free a newer call's lock). */
  async unlockIngest(token: string): Promise<void> {
    const key = `${this.prefix}:lock:msg-ingest`;
    if ((await this.kv.get(key)) === token) await this.kv.del(key);
  }

  // --- channels --------------------------------------------------------------------------------

  /** Deterministic id per (device, kind, source): repeat calls and races land on one record. */
  static deviceChannelId(deviceId: string, kind: ChannelKind, source: ChannelSource): string {
    return `chn_${sha256(`${deviceId}\n${kind}\n${source}`).slice(0, 24)}`;
  }

  /**
   * Finds or creates the channel a device reports for. An existing channel keeps its status (a
   * paused or removed channel stays that way); only the label follows the device.
   */
  async ensureDeviceChannel(f: { deviceId: string; kind: ChannelKind; source: ChannelSource; replyVia: ReplyVia; label: string }): Promise<Channel> {
    const id = ChannelsRepo.deviceChannelId(f.deviceId, f.kind, f.source);
    const now = this.clock().toISOString();
    const existing = await this.channels.get(id);
    if (existing) {
      if (f.label && existing.label !== f.label) return this.channels.put({ ...existing, label: f.label, updatedAt: now });
      return existing;
    }
    return this.channels.put({
      id,
      kind: f.kind,
      source: f.source,
      label: f.label,
      deviceId: f.deviceId,
      replyVia: f.replyVia,
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
  }

  getChannel(id: string) {
    return this.channels.get(id);
  }

  listChannels() {
    return this.channels.all();
  }

  /** Owner on/off goes through `setChannelOnOff` (lib/channels/manage.ts), which holds the ingest lock. */
  async setChannelStatus(id: string, status: Channel["status"]): Promise<Channel | null> {
    const c = await this.channels.get(id);
    if (!c) return null;
    return this.channels.put({ ...c, status, updatedAt: this.clock().toISOString() });
  }

  // --- threads ---------------------------------------------------------------------------------

  static threadKey(channelId: string, sourceThreadKey: string): string {
    return sha256(`${channelId}\n${sourceThreadKey}`);
  }

  async threadByKey(key: string): Promise<ChannelThread | null> {
    const id = await this.kv.get(`${this.prefix}:thrkey:${key}`);
    return id === null ? null : this.threads.get(id);
  }

  /**
   * Finds the thread for `key`, or creates it from `init`. The key index is claimed with SET NX
   * before the record is written, so concurrent creators converge on one thread id.
   */
  async findOrCreateThread(key: string, init: Omit<ChannelThread, "id" | "key" | "muted" | "messageCount" | "createdAt">): Promise<ChannelThread> {
    const indexKey = `${this.prefix}:thrkey:${key}`;
    const known = await this.kv.get(indexKey);
    if (known !== null) {
      const t = await this.threads.get(known);
      if (t) return t;
      // Index without a record (a write that died halfway): recreate the record under the same id.
      return this.threads.put({ ...init, id: known, key, muted: false, messageCount: 0, createdAt: this.clock().toISOString() });
    }
    const id = newId("thr");
    if (!(await this.kv.set(indexKey, id, { nx: true }))) {
      const winner = await this.kv.get(indexKey);
      const t = winner === null ? null : await this.threads.get(winner);
      if (t) return t;
      if (winner !== null) return this.threads.put({ ...init, id: winner, key, muted: false, messageCount: 0, createdAt: this.clock().toISOString() });
    }
    return this.threads.put({ ...init, id, key, muted: false, messageCount: 0, createdAt: this.clock().toISOString() });
  }

  getThread(id: string) {
    return this.threads.get(id);
  }

  listThreads() {
    return this.threads.all();
  }

  putThread(t: ChannelThread) {
    return this.threads.put(t);
  }

  /**
   * The owner stops (or resumes) SideKiqq reading a thread. Returns null for an unknown id.
   * Not under the ingest lock by itself: callers that act for the owner go through
   * `setThreadMuted` (lib/channels/manage.ts), which takes `lockIngest()` around this call.
   */
  async setMuted(threadId: string, muted: boolean): Promise<ChannelThread | null> {
    const t = await this.threads.get(threadId);
    if (!t) return null;
    return this.threads.put({ ...t, muted });
  }

  /** Title a muted thread keeps after a purge (the real title can be a name or a number). */
  static readonly PURGED_MUTED_TITLE = "Muted conversation";

  /**
   * "Delete what was collected" for one thread (docs/CHANNELS.md §7). Deletes the thread's stored
   * messages. An unmuted thread then loses its record (title, participants) and its source-key
   * index; a muted thread keeps a bare record (generic title, no participants, count 0) so the
   * owner's mute still holds if the channel is turned back on. The record goes before the index:
   * an index left without a record (a call that died halfway) is harmless, since
   * `findOrCreateThread` recreates an empty record for it. Callers hold the ingest lock
   * (lib/channels/manage.ts). Returns how many messages were deleted and whether the record went.
   */
  async purgeThread(thread: ChannelThread): Promise<{ deletedMessages: number; deletedThread: boolean }> {
    const col = this.messagesOf(thread.id);
    const deletedMessages = Object.keys(await this.kv.hgetall(col.key)).length;
    await this.kv.del(col.key);
    // Re-read the owner-set flag just before deciding, like trimThread.
    const fresh = await this.threads.get(thread.id);
    if (fresh?.muted ?? thread.muted) {
      const { client: _client, lastExtractedAt: _extracted, ...rest } = fresh ?? thread;
      await this.threads.put({ ...rest, title: ChannelsRepo.PURGED_MUTED_TITLE, participants: [], messageCount: 0 });
      return { deletedMessages, deletedThread: false };
    }
    await this.threads.delete(thread.id);
    const indexKey = `${this.prefix}:thrkey:${thread.key}`;
    if ((await this.kv.get(indexKey)) === thread.id) await this.kv.del(indexKey);
    return { deletedMessages, deletedThread: true };
  }

  /** Extends the ingest lock if it is still ours; false if it expired or another call holds it. */
  async refreshIngestLock(token: string): Promise<boolean> {
    const key = `${this.prefix}:lock:msg-ingest`;
    if ((await this.kv.get(key)) !== token) return false;
    await this.kv.set(key, token, { exSeconds: INGEST_LOCK_SECONDS });
    return true;
  }

  // --- messages --------------------------------------------------------------------------------

  /** True if this dedupe key was not seen before (and is now claimed). */
  claimDedupe(dedupeKey: string): Promise<boolean> {
    return this.kv.set(`${this.prefix}:msgdedupe:${dedupeKey}`, "1", { nx: true, exSeconds: DEDUPE_TTL_SECONDS });
  }

  async releaseDedupe(dedupeKey: string): Promise<void> {
    await this.kv.del(`${this.prefix}:msgdedupe:${dedupeKey}`);
  }

  putMessage(m: ChannelMessage) {
    return this.messagesOf(m.threadId).put(m);
  }

  /** A thread's stored messages, oldest first. */
  async messages(threadId: string): Promise<ChannelMessage[]> {
    return sortOldestFirst(await this.messagesOf(threadId).all());
  }

  /** Cut-off before which raw text is deleted. */
  retentionCutoff(): number {
    return this.clock().getTime() - this.limits.retentionDays * 86_400_000;
  }

  /**
   * Deletes a thread's messages past the retention window and beyond the per-thread cap (oldest
   * first), then records the remaining count on the thread. Returns the updated thread.
   */
  async trimThread(thread: ChannelThread): Promise<ChannelThread> {
    const col = this.messagesOf(thread.id);
    const rows = sortOldestFirst(await col.all());
    const cutoff = this.retentionCutoff();
    const expired = rows.filter((m) => Date.parse(m.at) < cutoff);
    const kept = rows.filter((m) => Date.parse(m.at) >= cutoff);
    const overflow = kept.length > this.limits.threadCap ? kept.slice(0, kept.length - this.limits.threadCap) : [];
    await Promise.all([...expired, ...overflow].map((m) => col.delete(m.id)));
    // Re-read the owner-set flag just before writing, so a mute set meanwhile isn't overwritten.
    const fresh = await this.threads.get(thread.id);
    return this.threads.put({ ...thread, muted: fresh?.muted ?? thread.muted, messageCount: kept.length - overflow.length });
  }

  /**
   * Keeps the tenant under the message cap: drops the oldest messages of the threads that were
   * quiet longest. Counts come from the thread records (exact after `trimThread`). Returns how many
   * messages were deleted.
   */
  async enforceTenantCap(): Promise<number> {
    const threads = (await this.threads.all()).filter((t) => t.messageCount > 0);
    let excess = threads.reduce((n, t) => n + t.messageCount, 0) - this.limits.tenantCap;
    if (excess <= 0) return 0;
    let deleted = 0;
    threads.sort((a, b) => a.lastMessageAt.localeCompare(b.lastMessageAt) || a.id.localeCompare(b.id));
    for (const t of threads) {
      if (excess <= 0) break;
      const col = this.messagesOf(t.id);
      const rows = sortOldestFirst(await col.all());
      const drop = rows.slice(0, Math.min(excess, rows.length));
      await Promise.all(drop.map((m) => col.delete(m.id)));
      // Keep a mute set meanwhile (e.g. after a slow call outlived the ingest lock).
      const fresh = await this.threads.get(t.id);
      await this.threads.put({ ...(fresh ?? t), messageCount: rows.length - drop.length });
      excess -= drop.length;
      deleted += drop.length;
    }
    return deleted;
  }
}

function sortOldestFirst(rows: ChannelMessage[]): ChannelMessage[] {
  return rows.sort((a, b) => a.at.localeCompare(b.at) || a.ingestedAt.localeCompare(b.ingestedAt) || a.id.localeCompare(b.id));
}
