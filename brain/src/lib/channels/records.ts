import { z } from "zod";
import { isoDate } from "../models";

/**
 * Stored channel records (docs/CHANNELS.md §2). Tenant-scoped: every key lives under the tenant
 * prefix (lib/repos/channels.ts). Message text and titles are untrusted input, like email bodies:
 * they never choose recipients and never reach a tool that sends.
 */

export const CHANNEL_KINDS = [
  "sms",
  "messenger",
  "facebook",
  "messenger_page",
  "instagram_dm",
  "whatsapp",
  "whatsapp_business",
  "voicemail",
] as const;
export const ChannelKindSchema = z.enum(CHANNEL_KINDS);
export type ChannelKind = z.infer<typeof ChannelKindSchema>;

export const ChannelSourceSchema = z.enum(["android_notification", "mac_bridge", "provider", "meta_api", "email"]);
export type ChannelSource = z.infer<typeof ChannelSourceSchema>;

export const ReplyViaSchema = z.enum(["notification_action", "composer", "provider", "meta_api", "mac_bridge", "none"]);
export type ReplyVia = z.infer<typeof ReplyViaSchema>;

export const ChannelStatusSchema = z.enum(["active", "paused", "needs_reauth", "removed"]);
export type ChannelStatus = z.infer<typeof ChannelStatusSchema>;

export const ChannelSchema = z.object({
  id: z.string().regex(/^chn_[0-9a-f]{24}$/),
  kind: ChannelKindSchema,
  source: ChannelSourceSchema,
  label: z.string().max(100),
  phoneNumberId: z.string().optional(),
  /** android_notification / mac_bridge: the device that reports it. */
  deviceId: z.string().optional(),
  /** Page id, IG account id, WABA phone id (never a token). */
  externalAccount: z.string().optional(),
  replyVia: ReplyViaSchema,
  status: ChannelStatusSchema,
  createdAt: isoDate,
  updatedAt: isoDate,
});
export type Channel = z.infer<typeof ChannelSchema>;

export const HandleKindSchema = z.enum(["phone", "psid", "igsid", "wa_id", "name"]);

export const ParticipantSchema = z.object({
  handle: z.string().min(1).max(128),
  handleKind: HandleKindSchema,
  name: z.string().max(200).optional(),
  isOwner: z.boolean(),
  contactId: z.string().optional(),
});
export type Participant = z.infer<typeof ParticipantSchema>;

export const MAX_PARTICIPANTS = 50;

export const ChannelThreadSchema = z.object({
  id: z.string(),
  channelId: z.string(),
  /** sha256(channelId + source thread key): dedupes threads, never shown. */
  key: z.string().regex(/^[0-9a-f]{64}$/),
  title: z.string().max(200),
  participants: z.array(ParticipantSchema).max(MAX_PARTICIPANTS),
  isGroup: z.boolean(),
  client: z.string().optional(),
  lastMessageAt: isoDate,
  lastExtractedAt: isoDate.optional(),
  muted: z.boolean(),
  /** Messages currently stored for this thread (kept by the ingest path; used for the tenant cap). */
  messageCount: z.number().int().min(0).default(0),
  createdAt: isoDate,
});
export type ChannelThread = z.infer<typeof ChannelThreadSchema>;

export const MESSAGE_TEXT_MAX = 4000;

export const ChannelMessageSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  channelId: z.string(),
  direction: z.enum(["in", "out"]),
  at: isoDate,
  from: ParticipantSchema,
  text: z.string().max(MESSAGE_TEXT_MAX),
  textComplete: z.boolean(),
  attachments: z.array(z.object({ kind: z.enum(["image", "audio", "video", "file", "other"]), note: z.string().max(200).optional() })).max(10),
  voicemail: z
    .object({ durationSec: z.number().min(0).optional(), transcriptBy: z.enum(["provider", "whisper", "deepgram", "carrier", "email"]) })
    .optional(),
  dedupeKey: z.string().regex(/^[0-9a-f]{64}$/),
  ingestedAt: isoDate,
  deviceId: z.string().optional(),
});
export type ChannelMessage = z.infer<typeof ChannelMessageSchema>;
