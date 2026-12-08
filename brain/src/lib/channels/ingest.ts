import { sha256 } from "../crypto";
import { HttpError } from "../http";
import type { DeviceRecord, IngestMessage, IngestMessagesRequest, IngestMessagesResponse } from "../models";
import { newId } from "../util";
import { ChannelsRepo } from "../repos/channels";
import { androidApp } from "./apps";
import { MAX_PARTICIPANTS, MESSAGE_TEXT_MAX, type Channel, type ChannelMessage, type ChannelThread, type Participant } from "./records";

/** Device kinds that may report messages. A `mac_bridge` kind comes later (docs/CHANNELS.md §5.1). */
export const INGEST_DEVICE_KINDS: readonly DeviceRecord["kind"][] = ["phone"];

/** A message time further ahead than this is treated as "now" (phone clock skew). */
const FUTURE_SKEW_MS = 5 * 60_000;

/** Control and format characters that have no place in a title, label or name. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

export function cleanLine(s: string | undefined, max: number): string {
  return (s ?? "").replace(CONTROL, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** Message text is stored as received (untrusted), minus NULs and other C0 controls except tab/newline. */
function cleanText(s: string): { text: string; cut: boolean } {
  const t = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  return t.length > MESSAGE_TEXT_MAX ? { text: t.slice(0, MESSAGE_TEXT_MAX), cut: true } : { text: t, cut: false };
}

/**
 * A device-reported sender. A "phone" handle must look like a phone number or short code; anything
 * else (an alphanumeric sender id, a contact name) is kept as a "name", the less trusted kind.
 */
export function deviceParticipant(from: IngestMessage["from"], isOwner: boolean): Participant {
  const name = cleanLine(from.name, 200) || undefined;
  if (from.handleKind === "phone") {
    const compact = from.handle.replace(/[\s\-().]/g, "");
    if (/^\+?[0-9]{3,15}$/.test(compact)) return { handle: compact, handleKind: "phone", ...(name ? { name } : {}), isOwner };
  }
  const handle = cleanLine(from.handle, 128) || "unknown";
  return { handle, handleKind: "name", ...(name ? { name } : {}), isOwner };
}

function participantId(p: Participant) {
  return `${p.isOwner ? "o" : "x"}|${p.handleKind}|${p.handle}`;
}

function mergeParticipants(existing: Participant[], add: Participant[]): Participant[] {
  const seen = new Set(existing.map(participantId));
  const out = [...existing];
  for (const p of add) {
    if (out.length >= MAX_PARTICIPANTS) break;
    if (seen.has(participantId(p))) continue;
    seen.add(participantId(p));
    out.push(p);
  }
  return out;
}

export function messageDedupeKey(channelId: string, threadKey: string, m: { externalId?: string; direction: string; from: Participant; at: string; text: string }): string {
  if (m.externalId) return sha256(`id\n${channelId}\n${m.externalId}`);
  const minute = new Date(m.at).toISOString().slice(0, 16);
  return sha256(`fp\n${threadKey}\n${m.direction}\n${m.from.handleKind}:${m.from.handle}\n${minute}\n${m.text}`);
}

/**
 * POST /api/messages/ingest (docs/CHANNELS.md §5.1, without extraction). Stores what a phone could
 * read, tenant-scoped through `repo`. The device names only the app package: kind, source and the
 * reply route come from the server-side allowlist and the caller, so a phone can never create a
 * thread that replies through a provider or Meta. Nothing here sends, and nothing in the reply can
 * trigger an action on the phone.
 */
export async function ingestMessages(repo: ChannelsRepo, device: DeviceRecord, body: IngestMessagesRequest, now: Date): Promise<IngestMessagesResponse> {
  if (!INGEST_DEVICE_KINDS.includes(device.kind)) throw new HttpError(403, "This device can't report messages", "wrong_device_kind");
  const app = androidApp(body.channel.appPackage);
  if (!app) throw new HttpError(400, "That app isn't supported", "unknown_app");

  const lock = await repo.lockIngest();
  if (!lock) throw new HttpError(429, "Another upload is in progress; retry shortly", "busy");
  try {
    const channel = await repo.ensureDeviceChannel({
      deviceId: device.id,
      kind: app.kind,
      source: "android_notification",
      replyVia: app.replyVia,
      label: cleanLine(body.channel.label, 100),
    });
    if (channel.status !== "active") throw new HttpError(409, "This channel is turned off", "channel_off");

    // Group by thread, keeping the device's order inside each thread.
    const byThread = new Map<string, IngestMessage[]>();
    for (const m of body.messages) {
      const list = byThread.get(m.threadKey);
      if (list) list.push(m);
      else byThread.set(m.threadKey, [m]);
    }

    let accepted = 0;
    let duplicates = 0;
    const mutedThreads: string[] = [];
    const cutoff = repo.retentionCutoff();
    for (const [sourceKey, msgs] of byThread) {
      const r = await ingestThread(repo, channel, device, sourceKey, msgs, now, cutoff);
      if (r === "muted") mutedThreads.push(sourceKey);
      else {
        accepted += r.accepted;
        duplicates += r.duplicates;
      }
    }
    if (accepted > 0) await repo.enforceTenantCap();
    return { accepted, duplicates, mutedThreads };
  } finally {
    await repo.unlockIngest(lock).catch(() => undefined);
  }
}

async function ingestThread(
  repo: ChannelsRepo,
  channel: Channel,
  device: DeviceRecord,
  sourceKey: string,
  msgs: IngestMessage[],
  now: Date,
  cutoff: number,
): Promise<"muted" | { accepted: number; duplicates: number }> {
  const key = ChannelsRepo.threadKey(channel.id, sourceKey);
  const latest = msgs[msgs.length - 1]!;
  const prepared = msgs.map((m) => prepare(m, now));
  const fallbackTitle = prepared.find((p) => !p.from.isOwner)?.from;
  // A batch without a title (notification fallback) never overwrites a known title; the sender name is
  // only a fallback for a new thread.
  const sentTitle = cleanLine(latest.threadTitle, 200);
  const newTitle = sentTitle || cleanLine(fallbackTitle?.name ?? fallbackTitle?.handle, 200) || "Conversation";
  // Group is sticky: a batch without MessagingStyle may report false for a group, and a group thread
  // must never look one-to-one (no reply drafts on groups, docs/CHANNELS.md §2).
  const sentGroup = msgs.some((m) => m.isGroup);
  let thread: ChannelThread | null = await repo.threadByKey(key);
  if (thread?.muted) return "muted";

  // Messages older than the retention window would be deleted at once: drop them up front.
  const fresh = prepared.filter((p) => Date.parse(p.at) >= cutoff);
  if (fresh.length === 0) return { accepted: 0, duplicates: 0 };

  thread ??= await repo.findOrCreateThread(key, {
    channelId: channel.id,
    title: newTitle,
    participants: [],
    isGroup: sentGroup,
    lastMessageAt: fresh[0]!.at,
  });
  if (thread.muted) return "muted";

  let accepted = 0;
  let duplicates = 0;
  const ingestedAt = now.toISOString();
  const added: Participant[] = [];
  let lastAt = thread.lastMessageAt;
  for (const p of fresh) {
    const dedupeKey = messageDedupeKey(channel.id, thread.key, { ...p, at: p.sourceAt });
    if (!(await repo.claimDedupe(dedupeKey))) {
      duplicates++;
      continue;
    }
    const row: ChannelMessage = {
      id: newId("msg"),
      threadId: thread.id,
      channelId: channel.id,
      direction: p.direction,
      at: p.at,
      from: p.from,
      text: p.text,
      textComplete: p.textComplete,
      attachments: p.attachments,
      dedupeKey,
      ingestedAt,
      deviceId: device.id,
    };
    try {
      await repo.putMessage(row);
    } catch (err) {
      // Free the key so the phone's retry can store it.
      await repo.releaseDedupe(dedupeKey).catch(() => undefined);
      throw err;
    }
    accepted++;
    added.push(p.from);
    if (p.at > lastAt) lastAt = p.at;
  }

  // Re-read so a mute set while this call ran is kept.
  const current = (await repo.getThread(thread.id)) ?? thread;
  const updated: ChannelThread = {
    ...current,
    title: sentTitle || current.title,
    isGroup: current.isGroup || sentGroup,
    participants: mergeParticipants(current.participants, added),
    lastMessageAt: lastAt > current.lastMessageAt ? lastAt : current.lastMessageAt,
  };
  await repo.trimThread(updated);
  return { accepted, duplicates };
}

function prepare(m: IngestMessage, now: Date) {
  const isOwner = m.direction === "out";
  const t = Date.parse(m.at);
  const at = new Date(t > now.getTime() + FUTURE_SKEW_MS ? now.getTime() : t).toISOString();
  const { text, cut } = cleanText(m.text);
  return {
    /** The device's own time, for the dedupe fingerprint (a clamped time would change between retries). */
    sourceAt: new Date(t).toISOString(),
    externalId: m.externalId,
    direction: m.direction,
    from: deviceParticipant(m.from, isOwner),
    at,
    text,
    textComplete: m.textComplete && !cut,
    attachments: m.attachments.map((a) => ({ kind: a.kind, ...(a.note ? { note: cleanLine(a.note, 200) } : {}) })),
  };
}
