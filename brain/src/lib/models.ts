import { z } from "zod";
import { buildReadback } from "./connectors/readback";
import { MAX_PUSH_ENDPOINT_LENGTH, isAllowedPushEndpoint, isValidP256dh, isValidPushAuth } from "./push/endpoint";

/**
 * Contract models (ARCHITECTURE.md). These are BINDING: Kotlin clients mirror them.
 * Stored records may carry extra internal fields; always serialise through the contract
 * schema (zod objects strip unknown keys) before returning to devices.
 */

export const IMPORTANCE = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "FYI"] as const;
export const ImportanceSchema = z.enum(IMPORTANCE);
export type Importance = z.infer<typeof ImportanceSchema>;

export const CONFIDENCE = ["CONFIRMED", "LIKELY", "INFERRED", "UNKNOWN"] as const;
export const ConfidenceSchema = z.enum(CONFIDENCE);
export type Confidence = z.infer<typeof ConfidenceSchema>;

/**
 * `web` is a signed-in browser (the owner dashboard / customer web app, docs/WEBAPP.md §6.3). It
 * never pairs with a code: web devices are created server-side for a web session.
 */
export const DEVICE_KINDS = ["watch", "glasses", "medallion", "phone", "reachy", "web"] as const;
export const DeviceKindSchema = z.enum(DEVICE_KINDS);
export type DeviceKind = z.infer<typeof DeviceKindSchema>;

/** Kinds that can pair with a one-time code (POST /api/devices/pair). */
export const PAIRABLE_DEVICE_KINDS = ["watch", "glasses", "medallion", "phone", "reachy"] as const satisfies readonly DeviceKind[];
export const PairableDeviceKindSchema = z.enum(PAIRABLE_DEVICE_KINDS);

/**
 * Which `device` values a paired device may put in an /api/ask body. The phone app also asks on
 * behalf of the medallion and Galaxy Glasses it relays for, and a Galaxy Watch set up from the phone
 * uses the phone's token (android/README.md); every other device asks as itself.
 * A `web` body from a non-web device, or a non-web body from a web device, is refused.
 */
export const ASK_DEVICE_RELAYS: Record<DeviceKind, readonly DeviceKind[]> = {
  phone: ["phone", "medallion", "glasses", "watch"],
  watch: ["watch"],
  glasses: ["glasses"],
  medallion: ["medallion"],
  reachy: ["reachy"],
  web: ["web"],
};

export const CATEGORIES = [
  "New Lead", "Existing Client", "Prospect", "Sales Opportunity", "Booking", "Project", "Scheduling",
  "Pricing", "Proposal", "Contract", "Payment", "Invoice", "Customer Service", "Complaint", "Problem",
  "Urgent", "Decision", "Internal", "Vendor", "Partner", "Personal", "Administrative", "Legal",
  "Financial", "Marketing", "Follow-Up", "Completed", "FYI",
] as const;
export const CategorySchema = z.enum(CATEGORIES);
export type Category = z.infer<typeof CategorySchema>;

export const isoDate = z.string().refine((s) => !Number.isNaN(Date.parse(s)), "must be an ISO-8601 date");

export const CommitmentStatusSchema = z.enum(["open", "done", "overdue"]);
export type CommitmentStatus = z.infer<typeof CommitmentStatusSchema>;

export const SourceSchema = z.object({
  kind: z.enum(["email", "meeting", "voice"]),
  ref: z.string().optional(),
});

export const CommitmentSchema = z.object({
  id: z.string(),
  who: z.string(),
  what: z.string(),
  madeAt: isoDate,
  dueAt: isoDate.optional(),
  dueInferred: z.boolean(),
  status: CommitmentStatusSchema,
  client: z.string().optional(),
  project: z.string().optional(),
  source: SourceSchema,
  confidence: ConfidenceSchema,
});
export type Commitment = z.infer<typeof CommitmentSchema>;

export const FollowUpSchema = z.object({
  id: z.string(),
  person: z.string(),
  client: z.string().optional(),
  reason: z.string(),
  daysQuiet: z.number().int().nonnegative().optional(),
  importance: ImportanceSchema,
  suggestedMessage: z.string().optional(),
  draftId: z.string().optional(),
});
export type FollowUp = z.infer<typeof FollowUpSchema>;

export const TopItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  why: z.string(),
  importance: ImportanceSchema,
  dueAt: isoDate.optional(),
});
export type TopItem = z.infer<typeof TopItemSchema>;

export const ActionSchema = z.object({
  type: z.enum(["draft_created", "commitment_added", "event_proposed"]),
  id: z.string(),
  summary: z.string(),
  /**
   * `draft_created` only: the Draft's kind, so a device can word its confirm step ("Send invite?")
   * and refuse kinds it doesn't know. Absent from older brains = "email".
   */
  draftKind: z.enum(["email", "calendar_invite", "calendar_hold"]).optional(),
});
export type Action = z.infer<typeof ActionSchema>;

export const BriefKindSchema = z.enum(["daily", "eod", "weekly"]);
export type BriefKind = z.infer<typeof BriefKindSchema>;

export const BriefSchema = z.object({
  kind: BriefKindSchema,
  generatedAt: isoDate,
  sections: z.array(z.object({ title: z.string(), items: z.array(z.string()) })),
  top5: z.array(TopItemSchema),
});
export type Brief = z.infer<typeof BriefSchema>;

// ---- API request/response bodies (contract) ----

export const AskRequestSchema = z.object({
  text: z.string().trim().min(1).max(8000),
  device: DeviceKindSchema,
  conversationId: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/).optional(),
});
export type AskRequest = z.infer<typeof AskRequestSchema>;

export const AskResponseSchema = z.object({
  reply: z.string(),
  spoken: z.string(),
  conversationId: z.string(),
  actions: z.array(ActionSchema),
});
export type AskResponse = z.infer<typeof AskResponseSchema>;

/**
 * A proactive alert. Same content as the FCM data push (title, body, kind and the string data keys),
 * kept in a short log so devices without FCM (Reachy Mini) can poll GET /api/alerts.
 */
export const AlertKindSchema = z.enum(["email", "commitment_overdue", "connection_needs_reauth"]);
export const AlertSchema = z.object({
  /** Monotonic sequence number as a string; also usable as a cursor. */
  id: z.string(),
  at: isoDate,
  title: z.string(),
  body: z.string(),
  kind: AlertKindSchema,
  importance: ImportanceSchema.optional(),
  priority: z.enum(["high", "normal"]),
  client: z.string().optional(),
  messageId: z.string().optional(),
  threadId: z.string().optional(),
  commitmentId: z.string().optional(),
});
export type Alert = z.infer<typeof AlertSchema>;

export const AlertsResponseSchema = z.object({
  items: z.array(AlertSchema),
  cursor: z.string(),
  more: z.boolean(),
});
export type AlertsResponse = z.infer<typeof AlertsResponseSchema>;

/**
 * Device commands (task layer + device routing). A command is started on one device and runs on
 * another (for example "call Dana" said to the watch opens the dialer on the phone).
 *
 * Every command is a hand-off (`user_finishes` in docs/CONNECTORS.md): the target device shows the
 * label and the owner taps to act. A device NEVER auto-launches a command, dials with ACTION_CALL,
 * or sends anything because of one. Fields are flat and optional per kind so clients that don't
 * know a new kind can still parse (and ignore) it.
 */
/**
 * `reachy_start` (phone): "start up Reachy" said to any device. The phone shows it and, only on the
 * owner's tap, starts the SideKiqq app on the robot through the LAN daemon and then queues a
 * `reachy_wake` (the same flow as the phone's Reachy card). The brain can't reach the robot's LAN.
 */
export const COMMAND_KINDS = ["open_url", "call_contact", "reachy_wake", "reachy_start"] as const;
export const CommandKindSchema = z.enum(COMMAND_KINDS);
export type CommandKind = z.infer<typeof CommandKindSchema>;

export const CALL_APPS = ["phone", "whatsapp"] as const;
export const REACHY_ACTIVITIES = ["chat", "brief", "dance", "game"] as const;
/** Activities a `reachy_start` may carry: what the phone's Reachy card offers (no game until Reachy has one). */
export const REACHY_START_ACTIVITIES = ["chat", "brief", "dance"] as const;
export const COMMAND_RESULTS = ["opened", "dismissed", "failed"] as const;
export const CommandResultSchema = z.enum(COMMAND_RESULTS);
export type CommandResult = z.infer<typeof CommandResultSchema>;

export const DeviceCommandSchema = z.object({
  id: z.string(),
  at: isoDate,
  expiresAt: isoDate,
  kind: CommandKindSchema,
  /** One line built by the brain from the structured fields; what the target shows before the owner taps. */
  label: z.string(),
  /** Device kind the command was started from (for "from your watch"). */
  from: DeviceKindSchema,
  /** open_url: https URL on the allowlist. */
  url: z.string().optional(),
  /** call_contact: normalised number, digits with an optional leading "+". */
  number: z.string().optional(),
  /** call_contact: display name the owner gave. */
  name: z.string().optional(),
  /** call_contact: which app's dialer to open. */
  app: z.enum(CALL_APPS).optional(),
  /** reachy_wake / reachy_start: what Reachy should offer once awake (reachy_start: chat, brief or dance). */
  activity: z.enum(REACHY_ACTIVITIES).optional(),
});
export type DeviceCommand = z.infer<typeof DeviceCommandSchema>;

/** Device-side target: a specific paired device id, or a device kind (most recently seen device of that kind). */
export const CommandTargetSchema = z
  .object({
    deviceId: z.string().trim().min(1).max(64).optional(),
    device: DeviceKindSchema.optional(),
  })
  .refine((t) => !(t.deviceId && t.device), "give deviceId or device, not both");

export const CreateCommandRequestSchema = z.object({
  kind: CommandKindSchema,
  target: CommandTargetSchema.optional(),
  url: z.string().trim().min(1).max(2048).optional(),
  number: z.string().trim().min(1).max(32).optional(),
  name: z.string().trim().min(1).max(80).optional(),
  app: z.enum(CALL_APPS).optional(),
  activity: z.enum(REACHY_ACTIVITIES).optional(),
});
export type CreateCommandRequest = z.infer<typeof CreateCommandRequestSchema>;

export const CreateCommandResponseSchema = z.object({
  command: DeviceCommandSchema,
  /** The device the command was queued for. */
  deviceId: z.string(),
  device: DeviceKindSchema,
});

export const CommandsResponseSchema = z.object({ items: z.array(DeviceCommandSchema) });

export const AckCommandRequestSchema = z.object({ result: CommandResultSchema });

export const TTS_VOICES = ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"] as const;
export const SpeakRequestSchema = z.object({
  text: z.string().trim().min(1),
  voice: z.enum(TTS_VOICES).optional(),
});
export type SpeakRequest = z.infer<typeof SpeakRequestSchema>;

/** A browser's PushSubscription (`subscription.toJSON()`), checked against the endpoint allowlist. */
export const WebPushSubscriptionSchema = z.object({
  endpoint: z
    .string()
    .max(MAX_PUSH_ENDPOINT_LENGTH)
    .refine(isAllowedPushEndpoint, { message: "endpoint must be https on a known browser push service" }),
  keys: z.object({
    p256dh: z.string().max(128).refine(isValidP256dh, { message: "keys.p256dh must be a base64url P-256 public key" }).transform((s) => s.replace(/=+$/, "")),
    auth: z.string().max(64).refine(isValidPushAuth, { message: "keys.auth must be a base64url 16-byte secret" }).transform((s) => s.replace(/=+$/, "")),
  }),
});
export type WebPushSubscription = z.infer<typeof WebPushSubscriptionSchema>;

export const PUSH_TRANSPORTS = ["fcm", "webpush"] as const;

/** `transport` defaults to "fcm", so the native apps' `{ fcmToken, device }` body is unchanged. */
export const FcmRegisterSchema = z.object({
  transport: z.literal("fcm").default("fcm"),
  fcmToken: z.string().trim().min(1).max(4096),
  device: z.string().trim().min(1).max(64),
});
/** Browsers (`web` devices) only (docs/WEBAPP.md §5). */
export const WebPushRegisterSchema = z.object({
  transport: z.literal("webpush"),
  subscription: WebPushSubscriptionSchema,
  /**
   * Set only by the service worker's `pushsubscriptionchange` handler: the endpoint the browser
   * rotated away from. The brain stores the new subscription only if this device still holds that
   * endpoint (or the push service just told us it was gone), so a rotation never turns alerts on
   * for a session that didn't tap "Turn on alerts" (docs/WEBAPP.md §5).
   */
  replaces: z.string().min(1).max(MAX_PUSH_ENDPOINT_LENGTH).optional(),
});
export const RegisterDeviceSchema = z.union([WebPushRegisterSchema, FcmRegisterSchema]);
export type RegisterDeviceRequest = z.infer<typeof RegisterDeviceSchema>;

// ---- Internal (server-side) records ----

export const StoredCommitmentSchema = CommitmentSchema.extend({
  status: z.enum(["open", "done"]), // "overdue" is derived on read from dueAt
  createdAt: isoDate,
  updatedAt: isoDate,
  completedAt: isoDate.optional(),
  notes: z.string().optional(),
});
export type StoredCommitment = z.infer<typeof StoredCommitmentSchema>;

export const StoredFollowUpSchema = FollowUpSchema.omit({ daysQuiet: true }).extend({
  lastContactAt: isoDate.optional(),
  createdAt: isoDate,
  updatedAt: isoDate,
  resolved: z.boolean().default(false),
  source: SourceSchema.optional(),
});
export type StoredFollowUp = z.infer<typeof StoredFollowUpSchema>;

export const RELATIONSHIP_HEALTH = ["Excellent", "Healthy", "Developing", "At Risk", "Dormant", "Lost"] as const;

export const ClientProfileSchema = z.object({
  id: z.string(),
  name: z.string(),
  organization: z.string().optional(),
  role: z.string().optional(),
  email: z.string().optional(),
  phone: z.string().optional(),
  location: z.string().optional(),
  relationshipType: z.string().optional(),
  relationshipHealth: z.enum(RELATIONSHIP_HEALTH).optional(),
  healthReason: z.string().optional(),
  howWeMet: z.string().optional(),
  needs: z.string().optional(),
  goals: z.string().optional(),
  budget: z.string().optional(),
  decisionMakers: z.string().optional(),
  timeline: z.string().optional(),
  preferences: z.string().optional(),
  currentStage: z.string().optional(),
  currentOpportunity: z.string().optional(),
  nextAction: z.string().optional(),
  notes: z.string().optional(),
  createdAt: isoDate,
  updatedAt: isoDate,
});
export type ClientProfile = z.infer<typeof ClientProfileSchema>;

export const TimelineEventSchema = z.object({
  id: z.string(),
  client: z.string().optional(),
  project: z.string().optional(),
  at: isoDate,
  event: z.string(),
  people: z.array(z.string()).default([]),
  categories: z.array(CategorySchema).default([]),
  importance: ImportanceSchema.default("LOW"),
  decision: z.string().optional(),
  commitment: z.string().optional(),
  nextAction: z.string().optional(),
  source: SourceSchema.optional(),
});
export type TimelineEvent = z.infer<typeof TimelineEventSchema>;

export const DecisionSchema = z.object({
  id: z.string(),
  what: z.string(),
  decidedAt: isoDate,
  people: z.array(z.string()).default([]),
  why: z.string().optional(),
  impact: z.string().optional(),
  followUp: z.string().optional(),
  client: z.string().optional(),
  project: z.string().optional(),
  confidence: ConfidenceSchema.default("CONFIRMED"),
  source: SourceSchema.optional(),
  createdAt: isoDate,
});
export type Decision = z.infer<typeof DecisionSchema>;

export const DRAFT_KINDS = ["email", "calendar_invite", "calendar_hold"] as const;
export const DraftKindSchema = z.enum(DRAFT_KINDS);
export type DraftKind = z.infer<typeof DraftKindSchema>;

export const DraftWhenSchema = z.object({ start: isoDate, end: isoDate });
export type DraftWhen = z.infer<typeof DraftWhenSchema>;

/** Video link added to a calendar invite when it is executed. "zoom" = a Zoom room made at approve time. */
export const DraftConferenceSchema = z.enum(["meet", "zoom"]);
export type DraftConference = z.infer<typeof DraftConferenceSchema>;

/**
 * Stored records written before the connector framework (slice 3) have `gmailDraftId` /
 * `gmailMessageId` and no `kind`, `connectorId` or `readback`. Map them on read so pending drafts
 * created before the change still list and approve (docs/CONNECTORS.md §5).
 */
function upgradeLegacyDraft(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const d: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  if (d.providerDraftId === undefined && typeof d.gmailDraftId === "string") d.providerDraftId = d.gmailDraftId;
  if (d.providerMessageId === undefined && typeof d.gmailMessageId === "string") d.providerMessageId = d.gmailMessageId;
  // The old names are read only, never written back: a record re-saved from here on has only
  // providerDraftId/providerMessageId (the one-release rollback mirror is gone).
  delete d.gmailDraftId;
  delete d.gmailMessageId;
  if (typeof d.readback !== "string" || !d.readback) {
    // The same code-built template new drafts get (legacy drafts are always email).
    const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
    const kind = DraftKindSchema.safeParse(d.kind ?? "email");
    const when = DraftWhenSchema.safeParse(d.when);
    d.readback = buildReadback({
      kind: kind.success ? kind.data : "email",
      to: strs(d.to),
      cc: strs(d.cc),
      subject: typeof d.subject === "string" ? d.subject : "",
      ...(when.success ? { when: when.data } : {}),
      ...(d.conference === "meet" || d.conference === "zoom" ? { conference: d.conference } : {}),
      ...(typeof d.location === "string" ? { location: d.location } : {}),
    });
  }
  return d;
}

/**
 * A pending action the owner must confirm (docs/CONNECTORS.md §5). Every confirm-tier action is a
 * Draft, so `POST /api/drafts/:id/approve` stays the only executor. `readback` is built in code by
 * DraftsRepo.create (lib/connectors/readback.ts), never by the model.
 */
export const DraftSchema = z.preprocess(
  upgradeLegacyDraft,
  z
    .object({
      id: z.string(),
      status: z.enum(["pending", "sent", "discarded"]),
      createdAt: isoDate,
      sentAt: isoDate.optional(),
      /** Absent on old records = "email". */
      kind: DraftKindSchema.default("email"),
      /** Absent on old records = "google". */
      connectorId: z.string().min(1).default("google"),
      /** Email only: the provider's draft id (the Gmail draft id). Replaces `gmailDraftId`. */
      providerDraftId: z.string().min(1).optional(),
      /** Set once sent. Replaces `gmailMessageId`. */
      providerMessageId: z.string().optional(),
      /** Recipients (email) or attendees (calendar_invite); empty for calendar_hold. */
      to: z.array(z.string()),
      cc: z.array(z.string()).default([]),
      /** Email subject, or the event title for calendar kinds. */
      subject: z.string(),
      /** Email body, or the event description for calendar kinds. */
      body: z.string(),
      /** ONE sentence the device speaks before asking for "send it". Built in code, never by the model. */
      readback: z.string().min(1),
      /** Calendar kinds only. */
      when: DraftWhenSchema.optional(),
      /** Calendar kinds only: the event location (untrusted model text, shown, never spoken). */
      location: z.string().optional(),
      /** calendar_invite only: a video link the executor adds ("meet" = Google Meet, "zoom" = a Zoom room made at approve time). */
      conference: DraftConferenceSchema.optional(),
      /**
       * calendar_invite with conference "zoom" only: the Zoom room the executor created on an
       * earlier approve attempt, saved BEFORE the event write so a retried approve reuses it
       * instead of making a second room. Internal: never returned by GET /api/drafts.
       */
      videoRoom: z.object({ provider: z.literal("zoom"), meetingId: z.string().min(1), joinUrl: z.string().min(1), passcode: z.string().optional() }).optional(),
      threadId: z.string().optional(),
      client: z.string().optional(),
      followupId: z.string().optional(),
    })
    .superRefine((d, ctx) => {
      const issue = (message: string, path: string) => ctx.addIssue({ code: "custom", message, path: [path] });
      if (d.kind === "email") {
        if (d.to.length < 1) issue("an email needs at least one recipient", "to");
        if (d.when) issue("an email has no time", "when");
        if (d.location !== undefined) issue("an email has no location", "location");
        if (d.conference) issue("an email has no conference link", "conference");
        if (d.videoRoom) issue("an email has no video room", "videoRoom");
      } else {
        if (!d.when) issue("a calendar draft needs a start and end", "when");
        else if (Date.parse(d.when.end) <= Date.parse(d.when.start)) issue("end must be after start", "when");
        if (d.kind === "calendar_invite" && d.to.length < 1) issue("an invite needs at least one attendee", "to");
        if (d.kind === "calendar_hold" && (d.to.length > 0 || d.cc.length > 0)) issue("a hold has no attendees", "to");
        if (d.kind === "calendar_hold" && d.conference) issue("a hold has no conference link", "conference");
        if (d.videoRoom && d.conference !== "zoom") issue("only a Zoom invite has a Zoom room", "videoRoom");
        if (d.providerDraftId) issue("only email drafts have a provider draft", "providerDraftId");
      }
    }),
);
export type Draft = z.output<typeof DraftSchema>;

/** One item of `GET /api/drafts` (ARCHITECTURE.md). Pending drafts only, so no status. */
export const DraftListItemSchema = z.object({
  id: z.string(),
  kind: DraftKindSchema,
  to: z.array(z.string()),
  cc: z.array(z.string()),
  subject: z.string(),
  body: z.string(),
  readback: z.string(),
  when: DraftWhenSchema.optional(),
  location: z.string().optional(),
  conference: DraftConferenceSchema.optional(),
  client: z.string().optional(),
  createdAt: isoDate,
});
export type DraftListItem = z.infer<typeof DraftListItemSchema>;

/** A queued command as stored: the contract fields plus routing and delivery state (never returned as-is). */
export const StoredCommandSchema = DeviceCommandSchema.extend({
  targetDeviceId: z.string(),
  fromDeviceId: z.string(),
  status: z.enum(["pending", ...COMMAND_RESULTS]),
  ackedAt: isoDate.optional(),
});
export type StoredCommand = z.infer<typeof StoredCommandSchema>;

export const DeviceRecordSchema = z.object({
  id: z.string(),
  kind: DeviceKindSchema,
  name: z.string().optional(),
  tokenHash: z.string(),
  fcmToken: z.string().optional(),
  fcmDevice: z.string().optional(),
  createdAt: isoDate,
  lastSeenAt: isoDate.optional(),
  revoked: z.boolean().default(false),
});
export type DeviceRecord = z.infer<typeof DeviceRecordSchema>;

/** `GET /api/devices` (owner only): what the owner may see of a device. Never a token, hash or push endpoint. */
export const DeviceSummarySchema = z.object({
  id: z.string(),
  kind: DeviceKindSchema,
  name: z.string().optional(),
  createdAt: isoDate,
  lastSeenAt: isoDate.optional(),
  /** It holds a push target (FCM token, or a Web Push subscription for `web`). */
  alerts: z.boolean(),
});
export type DeviceSummary = z.infer<typeof DeviceSummarySchema>;

/**
 * `POST /api/devices/:id/revoke` (owner only). `sessionEnded` is there for every `web` device and
 * no other kind: false means the browser's dashboard sign-in couldn't be found, so its cookie may still open the
 * dashboard until it expires (rotate SESSION_SECRET to sign out every browser).
 */
export const RevokeDeviceResponseSchema = z.object({ ok: z.literal(true), sessionEnded: z.boolean().optional() });
export type RevokeDeviceResponse = z.infer<typeof RevokeDeviceResponseSchema>;

// --- Connector requests ("request a connector" flow, docs/CONNECTOR_REQUESTS.md) ------------
// The owner asks for a service SideKiqq can't use yet. The brain only LOGS the request: nothing
// is built, connected or enabled here. The build crew builds only requests the owner has marked
// "accepted", as a pull request, and a connector goes live only after the owner merges it and
// connects the service. Owner-only endpoints; devices never call these.

export const CONNECTOR_REQUEST_STATUSES = ["new", "accepted", "building", "in_review", "live", "declined"] as const;
export const ConnectorRequestStatusSchema = z.enum(CONNECTOR_REQUEST_STATUSES);
export type ConnectorRequestStatus = z.infer<typeof ConnectorRequestStatusSchema>;
/** Statuses where the request is finished; a new ask for the same service opens a fresh request. */
export const CLOSED_CONNECTOR_REQUEST_STATUSES: readonly ConnectorRequestStatus[] = ["live", "declined"];

export const CONNECTOR_CATEGORIES = ["email", "calendar", "contacts", "files", "video", "messaging", "grocery", "tasks", "other"] as const;
export const ConnectorCategorySchema = z.enum(CONNECTOR_CATEGORIES);

export const CONNECTOR_SERVICE_MAX = 80;
export const CONNECTOR_PURPOSE_MAX = 500;
export const CONNECTOR_NOTE_MAX = 1000;

// Request text is owner speech (or, if the model was misled, third-party text). It is stored and
// shown as plain data: no URLs, no control characters, no markup brackets.
const plainText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    // \p{Cc}/\p{Cf}/\p{Zl}/\p{Zp}: control, bidi-override, zero-width and line-separator characters.
    .refine((s) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>`]/u.test(s), "must be plain text")
    // Scheme, "www." or anything shaped like a host name ("evil.io", "mcp.evil.io/sse").
    .refine((s) => !/:\/\/|\bwww\.|[\p{L}\p{N}-]\.\p{L}{2,}/iu.test(s), "must not contain a URL or domain name");

export const ConnectorServiceNameSchema = plainText(CONNECTOR_SERVICE_MAX).refine(
  (s) => /^[\p{L}\p{N}][\p{L}\p{N} .&+'’()/-]*$/u.test(s),
  "service name may contain only letters, digits, spaces and . & + ' ( ) / -",
);
export const ConnectorPurposeSchema = plainText(CONNECTOR_PURPOSE_MAX);

/** Only links to a pull request on GitHub. */
export const PullRequestUrlSchema = z
  .string()
  .trim()
  .max(200)
  .regex(/^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}\/pull\/\d{1,7}$/, "must be a GitHub pull request URL");

export const ConnectorRequestSchema = z.object({
  id: z.string(),
  service: z.string(),
  /** Normalised service name used for de-duplication. */
  serviceKey: z.string(),
  purpose: z.string(),
  category: ConnectorCategorySchema.default("other"),
  status: ConnectorRequestStatusSchema,
  source: z.object({ kind: z.enum(["voice", "owner"]), device: DeviceKindSchema.optional() }),
  /** How many times the owner has asked for this service while the request was open. */
  requestCount: z.number().int().min(1),
  prUrl: PullRequestUrlSchema.optional(),
  note: z.string().max(CONNECTOR_NOTE_MAX).optional(),
  createdAt: isoDate,
  updatedAt: isoDate,
});
export type ConnectorRequest = z.infer<typeof ConnectorRequestSchema>;

/**
 * A row in the platform queue `g:connreq` (docs/WEBAPP.md §3.3): the request plus who asked, as
 * `sha256(tenantId)` only (`null` for an owner row whose tenant id wasn't known). `fromOwner` marks
 * the owner's own requests. No other tenant data is stored with a row.
 */
export const QueuedConnectorRequestSchema = ConnectorRequestSchema.extend({
  tenant: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  fromOwner: z.boolean(),
});
export type QueuedConnectorRequest = z.infer<typeof QueuedConnectorRequestSchema>;

/** What a customer may see of its own requests: no owner note, PR link, tenant hash or source. */
export type CustomerConnectorRequest = Pick<
  ConnectorRequest,
  "id" | "service" | "purpose" | "category" | "status" | "requestCount" | "createdAt" | "updatedAt"
>;

export const CreateConnectorRequestSchema = z.object({
  service: ConnectorServiceNameSchema,
  purpose: ConnectorPurposeSchema,
  category: ConnectorCategorySchema.default("other"),
});
export type CreateConnectorRequest = z.infer<typeof CreateConnectorRequestSchema>;

export const UpdateConnectorRequestSchema = z
  .object({
    status: ConnectorRequestStatusSchema.optional(),
    prUrl: PullRequestUrlSchema.nullable().optional(),
    note: z.string().trim().max(CONNECTOR_NOTE_MAX).refine((s) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s), "must be plain text").nullable().optional(),
  })
  .strict()
  .refine((o) => o.status !== undefined || o.prUrl !== undefined || o.note !== undefined, "nothing to update");
export type UpdateConnectorRequest = z.infer<typeof UpdateConnectorRequestSchema>;

// ---------------------------------------------------------------------------
// Channels: message ingestion from devices (docs/CHANNELS.md §2, §5.1). Read-only: nothing here sends.

/** Device-sent text is untrusted; these limits bound what one call can store. */
export const INGEST_MAX_MESSAGES = 50;
export const INGEST_MAX_BYTES = 64 * 1024;

/**
 * What a phone reports about one message it could read (a notification). The device never names the
 * channel `kind`, `source`, `replyVia` or a connector: the brain derives those (lib/channels/ingest.ts).
 */
export const IngestMessageSchema = z.object({
  /** The source's stable conversation id (notification shortcut/conversation id or LocusId). Never a title. */
  threadKey: z.string().min(1).max(256),
  threadTitle: z.string().max(500).default(""),
  isGroup: z.boolean().default(false),
  /** "out" = the owner's own message (e.g. a MessagingStyle entry from the device user). Default "in". */
  direction: z.enum(["in", "out"]).default("in"),
  from: z.object({
    handle: z.string().min(1).max(128),
    /** Devices only see phone numbers or display names; API ids (psid/igsid/wa_id) come from webhooks only. */
    handleKind: z.enum(["phone", "name"]),
    name: z.string().max(200).optional(),
  }),
  at: z.string().datetime({ offset: true }),
  /** Longer text is cut to 4000 characters and marked incomplete. */
  text: z.string().max(20_000),
  /** false when a notification preview may be cut off. */
  textComplete: z.boolean(),
  attachments: z
    .array(z.object({ kind: z.enum(["image", "audio", "video", "file", "other"]), note: z.string().max(200).optional() }))
    .max(10)
    .default([]),
  /** The source's own message id, when it has one (used for dedupe). */
  externalId: z.string().min(1).max(256).optional(),
});
export type IngestMessage = z.infer<typeof IngestMessageSchema>;

export const IngestMessagesRequestSchema = z.object({
  channel: z.object({
    /** Android package name of the app the notification came from; mapped through a server-side allowlist. */
    appPackage: z.string().min(1).max(128).regex(/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/, "must be a package name"),
    /** Shown to the owner ("Stimmel's Pixel — Messages"). */
    label: z.string().max(100).default(""),
  }),
  messages: z.array(IngestMessageSchema).min(1).max(INGEST_MAX_MESSAGES),
});
export type IngestMessagesRequest = z.infer<typeof IngestMessagesRequestSchema>;

export const IngestMessagesResponseSchema = z.object({
  /** Messages stored by this call. */
  accepted: z.number().int().min(0),
  /** Messages already stored earlier (same dedupe key), so not stored again. */
  duplicates: z.number().int().min(0),
  /** The `threadKey`s (as the device sent them) the owner muted: stop sending those. */
  mutedThreads: z.array(z.string()),
});
export type IngestMessagesResponse = z.infer<typeof IngestMessagesResponseSchema>;
