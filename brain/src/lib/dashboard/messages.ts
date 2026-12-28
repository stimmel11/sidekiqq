import type { TenantDeps } from "../deps";
import type { Channel, ChannelKind, ChannelMessage, ChannelThread } from "../channels/records";

/**
 * Read-only data for the dashboard Messages screen (docs/CHANNELS.md §5.2, build step 2). It shows
 * what the signed-in tenant's phones reported, nothing more: no route here changes a channel,
 * thread or message, and nothing here can send. Message text, titles and names are untrusted (the
 * sender controls them): the pages render them as plain text only, never as links or HTML.
 *
 * View rows deliberately leave out the thread `key` (never shown, docs/CHANNELS.md §2), participant
 * handles other than a message's own sender, device ids and dedupe keys.
 */

/** Threads listed on the Messages screen, newest activity first. */
export const MESSAGES_THREAD_LIMIT = 100;
/** Messages shown on a thread screen (the newest ones, displayed oldest first). */
export const THREAD_VIEW_MESSAGE_LIMIT = 200;

const THREAD_ID = /^thr_[A-Za-z0-9_-]{1,64}$/;

const KIND_LABEL: Record<ChannelKind, string> = {
  sms: "Text messages",
  messenger: "Messenger",
  facebook: "Facebook",
  messenger_page: "Page Messenger",
  instagram_dm: "Instagram DMs",
  whatsapp: "WhatsApp",
  whatsapp_business: "WhatsApp Business",
  voicemail: "Voicemail",
};

const STATUS_LABEL: Record<Channel["status"], string | null> = {
  active: null,
  paused: "Paused",
  needs_reauth: "Needs reconnecting",
  removed: "Removed",
};

export type ChannelView = {
  id: string;
  kindLabel: string;
  label: string;
  /** null when the channel is active. */
  statusLabel: string | null;
};

export type ThreadSummary = {
  id: string;
  title: string;
  channel: ChannelView;
  isGroup: boolean;
  muted: boolean;
  /** Messages stored for the thread (may still include expired ones until the thread is trimmed). */
  messageCount: number;
  lastMessageAt: string;
  client?: string;
};

export type MessagesOverview = {
  channels: ChannelView[];
  threads: ThreadSummary[];
  /** Threads left out by MESSAGES_THREAD_LIMIT. */
  moreThreads: number;
};

export type MessageView = {
  id: string;
  direction: "in" | "out";
  at: string;
  /** "You" for the owner's own messages, else the sender's name, else their handle. */
  sender: string;
  text: string;
  textComplete: boolean;
  attachments: string[];
  voicemail: boolean;
};

export type ThreadView = {
  thread: ThreadSummary;
  messages: MessageView[];
  /** Older messages within the retention window not shown (THREAD_VIEW_MESSAGE_LIMIT). */
  olderHidden: number;
};

function channelView(c: Channel): ChannelView {
  return { id: c.id, kindLabel: KIND_LABEL[c.kind], label: c.label || KIND_LABEL[c.kind], statusLabel: STATUS_LABEL[c.status] };
}

function summary(t: ChannelThread, channel: ChannelView): ThreadSummary {
  return {
    id: t.id,
    title: t.title || "(untitled conversation)",
    channel,
    isGroup: t.isGroup,
    muted: t.muted,
    messageCount: t.messageCount,
    lastMessageAt: t.lastMessageAt,
    ...(t.client ? { client: t.client } : {}),
  };
}

function newestFirst(a: ChannelThread, b: ChannelThread) {
  return b.lastMessageAt.localeCompare(a.lastMessageAt) || a.id.localeCompare(b.id);
}

/**
 * The tenant's channels and its most recently active threads. A thread whose channel record is
 * missing is skipped (it can't be labelled honestly, and a half-written record is not worth showing).
 */
export async function loadMessagesOverview(deps: Pick<TenantDeps, "repos">): Promise<MessagesOverview> {
  const repo = deps.repos.channels;
  const [channels, threads] = await Promise.all([repo.listChannels(), repo.listThreads()]);
  const views = new Map(channels.map((c) => [c.id, channelView(c)]));
  const known = threads.filter((t) => views.has(t.channelId)).sort(newestFirst);
  return {
    channels: [...views.values()].sort((a, b) => a.kindLabel.localeCompare(b.kindLabel) || a.label.localeCompare(b.label) || a.id.localeCompare(b.id)),
    threads: known.slice(0, MESSAGES_THREAD_LIMIT).map((t) => summary(t, views.get(t.channelId)!)),
    moreThreads: Math.max(0, known.length - MESSAGES_THREAD_LIMIT),
  };
}

function sender(m: ChannelMessage): string {
  if (m.direction === "out" || m.from.isOwner) return "You";
  return m.from.name || m.from.handle;
}

function attachmentLabel(a: ChannelMessage["attachments"][number]): string {
  const kind = { image: "Photo", audio: "Audio", video: "Video", file: "File", other: "Attachment" }[a.kind];
  return a.note ? `${kind}: ${a.note}` : kind;
}

function messageView(m: ChannelMessage): MessageView {
  return {
    id: m.id,
    direction: m.direction,
    at: m.at,
    sender: sender(m),
    text: m.text,
    textComplete: m.textComplete,
    attachments: m.attachments.map(attachmentLabel),
    voicemail: !!m.voicemail,
  };
}

/**
 * One thread with its newest stored messages, oldest first. Null for an id that isn't a thread id,
 * a thread this tenant doesn't hold, or a thread whose channel record is gone. Messages stored for
 * another thread id are never shown here (each thread's messages live under their own key).
 */
export async function loadThreadView(deps: Pick<TenantDeps, "repos">, threadId: string): Promise<ThreadView | null> {
  if (!THREAD_ID.test(threadId)) return null;
  const repo = deps.repos.channels;
  const thread = await repo.getThread(threadId);
  if (!thread) return null;
  const channel = await repo.getChannel(thread.channelId);
  if (!channel) return null;
  // Past the retention window, text is shown as gone even before the repo's trim has run (a thread
  // that went quiet is trimmed only on its next write; docs/CHANNELS.md §7).
  const cutoff = repo.retentionCutoff();
  const all = (await repo.messages(thread.id)).filter((m) => m.threadId === thread.id && Date.parse(m.at) >= cutoff);
  const shown = all.slice(-THREAD_VIEW_MESSAGE_LIMIT);
  return { thread: summary(thread, channelView(channel)), messages: shown.map(messageView), olderHidden: all.length - shown.length };
}
