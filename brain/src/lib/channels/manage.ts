import { z } from "zod";
import { HttpError } from "../http";
import { isoDate } from "../models";
import type { ChannelsRepo } from "../repos/channels";
import { ChannelKindSchema, ChannelStatusSchema, ReplyViaSchema, type Channel, type ChannelThread } from "./records";

/**
 * Owner controls for channels (docs/CHANNELS.md §7: "turning a channel off stops ingestion",
 * "threads can be muted"). Every change takes the tenant's ingest lock, so once the reply is back no
 * upload that started earlier can still store a message for a paused channel or a muted thread, or
 * write back the old flag. Nothing here sends, deletes messages or reaches a device.
 */

/** What the owner sees of a channel. No device token, phone number id or external account id. */
export const ChannelSummarySchema = z.object({
  id: z.string(),
  kind: ChannelKindSchema,
  label: z.string(),
  status: ChannelStatusSchema,
  replyVia: ReplyViaSchema,
  deviceId: z.string().optional(),
  createdAt: isoDate,
  updatedAt: isoDate,
});
export type ChannelSummary = z.infer<typeof ChannelSummarySchema>;

/**
 * What the owner sees of a thread: no participant list, no source key, no message text. `title` can
 * be a sender's handle when the source gave no name (owner-only, so that is fine).
 */
export const ThreadSummarySchema = z.object({
  id: z.string(),
  channelId: z.string(),
  title: z.string(),
  isGroup: z.boolean(),
  muted: z.boolean(),
  lastMessageAt: isoDate,
  messageCount: z.number().int().min(0),
  createdAt: isoDate,
});
export type ThreadSummary = z.infer<typeof ThreadSummarySchema>;

/** Only on/off: `needs_reauth` is set by the system and `removed` comes with deletion (later). */
export const SetChannelStatusRequestSchema = z.object({ status: z.enum(["active", "paused"]) }).strict();
export const MuteThreadRequestSchema = z.object({ muted: z.boolean() }).strict();

const CHANNEL_ID = /^chn_[0-9a-f]{24}$/;
const THREAD_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function channelSummary(c: Channel): ChannelSummary {
  return {
    id: c.id,
    kind: c.kind,
    label: c.label,
    status: c.status,
    replyVia: c.replyVia,
    ...(c.deviceId ? { deviceId: c.deviceId } : {}),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

export function threadSummary(t: ChannelThread): ThreadSummary {
  return {
    id: t.id,
    channelId: t.channelId,
    title: t.title,
    isGroup: t.isGroup,
    muted: t.muted,
    lastMessageAt: t.lastMessageAt,
    messageCount: t.messageCount,
    createdAt: t.createdAt,
  };
}

async function channelOr404(repo: ChannelsRepo, id: string): Promise<Channel> {
  const c = CHANNEL_ID.test(id) ? await repo.getChannel(id) : null;
  if (!c) throw new HttpError(404, "No such channel", "not_found");
  return c;
}

/** Runs `fn` under the tenant's ingest lock; 429 `busy` while an upload is running. */
async function underIngestLock<T>(repo: ChannelsRepo, fn: () => Promise<T>): Promise<T> {
  const lock = await repo.lockIngest();
  if (!lock) throw new HttpError(429, "A message upload is in progress; retry shortly", "busy");
  try {
    return await fn();
  } finally {
    await repo.unlockIngest(lock).catch(() => undefined);
  }
}

/** The tenant's channels, oldest first. */
export async function listChannelSummaries(repo: ChannelsRepo): Promise<ChannelSummary[]> {
  const rows = await repo.listChannels();
  rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  return rows.map(channelSummary);
}

/** One channel's threads, most recent message first. 404 for an unknown channel. */
export async function listThreadSummaries(repo: ChannelsRepo, channelId: string): Promise<ThreadSummary[]> {
  const channel = await channelOr404(repo, channelId);
  const rows = (await repo.listThreads()).filter((t) => t.channelId === channel.id);
  rows.sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt) || a.id.localeCompare(b.id));
  return rows.map(threadSummary);
}

/**
 * Turns a channel on or off. Paused: the phone's next upload gets 409 `channel_off` and nothing is
 * stored. Same status again is a no-op. A `removed` or `needs_reauth` channel can't be switched here
 * (409 `channel_locked`). Stored messages are kept (deleting them is a separate, later step).
 */
export async function setChannelOnOff(repo: ChannelsRepo, channelId: string, status: "active" | "paused"): Promise<ChannelSummary> {
  await channelOr404(repo, channelId);
  return underIngestLock(repo, async () => {
    const current = await channelOr404(repo, channelId); // re-read under the lock
    if (current.status === status) return channelSummary(current);
    if (current.status !== "active" && current.status !== "paused") {
      throw new HttpError(409, "This channel can't be switched on or off here", "channel_locked");
    }
    const updated = await repo.setChannelStatus(current.id, status);
    if (!updated) throw new HttpError(404, "No such channel", "not_found");
    return channelSummary(updated);
  });
}

/**
 * Mutes or unmutes one thread of a channel. A muted thread's new messages are not stored; the phone
 * is told through `mutedThreads` on its next upload. Same value again is a no-op. 404 if the thread
 * is not this channel's. Stored messages are kept.
 */
export async function setThreadMuted(repo: ChannelsRepo, channelId: string, threadId: string, muted: boolean): Promise<ThreadSummary> {
  await channelOr404(repo, channelId);
  if (!THREAD_ID.test(threadId)) throw new HttpError(404, "No such thread", "not_found");
  return underIngestLock(repo, async () => {
    const t = await repo.getThread(threadId);
    if (!t || t.channelId !== channelId) throw new HttpError(404, "No such thread", "not_found");
    if (t.muted === muted) return threadSummary(t);
    const updated = await repo.setMuted(t.id, muted);
    if (!updated) throw new HttpError(404, "No such thread", "not_found");
    return threadSummary(updated);
  });
}
