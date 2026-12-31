# SideKiqq Communication Channels — Design

Status: design only (2026-12-07). Nothing here is built yet. It plans how SideKiqq reads
Facebook, SMS and voicemail, tracks commitments and follow-ups from them, and drafts replies. It
fits the connector framework (`docs/CONNECTORS.md`) and the multi-tenant accounts plan
(`docs/WEBAPP.md` §3).

The rules that do not change:

- Nothing is sent except through `POST /api/drafts/:id/approve`, after an explicit confirm. That
  includes texts the phone sends (§6). No message, notification, webhook, voice phrase or device
  command can send by itself.
- Channel text is untrusted input, the same as email (`docs/CONNECTORS.md` §4.4). It never picks
  recipients and never reaches a tool that sends. A recipient comes only from the source's own
  sender field (provider/Meta webhook, the notification's conversation) or from a clear contact
  lookup / digits the owner said (the `call_contact` rule in `ARCHITECTURE.md`), never from
  message or email body text.
- One documented exception to "nothing is sent": carrier-required STOP/HELP auto-replies on
  provider numbers (§5.4). They are fixed texts handled by the provider, carry no message content
  and are not SideKiqq replies.
- One customer's messages are never readable with another customer's credentials. Every record
  below lives under the tenant prefix.

Owner decisions this builds on (PROGRESS.md, 2026-11-28): every Facebook channel a user can
connect as a user (personal Messenger, groups, Pages); SMS on Android and iPhone with more than
one number per customer; voicemail for personal cells and business lines, with call forwarding
undecided; replies drafted for approval; the owner and paying customers as the audience.

Labels used below: **CONFIRMED** = checked in the vendor's current docs on 2026-12-07 (sources at
the end); **LIKELY** = well supported but not checked against a primary source today; **OPEN** =
needs testing or an owner decision. Prices are list prices on 2026-12-07 and change.

---

## 1. What is possible, channel by channel

### 1.1 Facebook

| Path | Covers | Status | Needs |
|---|---|---|---|
| Messenger Platform (Graph API) | **Page** inboxes only | CONFIRMED: the Messenger Platform and its policy cover Page and Instagram professional accounts. There is no API for a person's own Messenger inbox. | A Meta app, Business Verification, App Review for `pages_messaging` (+ `pages_manage_metadata` for webhooks), the Page connected by a Page admin. Replies only inside the 24 h standard window (7 days after a click-to-Messenger ad), or 7 days with the Human Agent tag for manual replies (its own App Review permission, `human_agent`). |
| Instagram Messaging API | Instagram **professional** (business/creator) DMs | CONFIRMED (same policy and windows) | Same app, App Review for the Instagram messaging permission, a professional account. |
| Groups API | — | CONFIRMED gone: removed in Graph API v19 (Jan 2024), shut off for all versions in April 2024. | Nothing official is left. |
| Personal Messenger via unofficial bridges (logging in as the user, e.g. mautrix-meta style) | Personal inbox | Possible technically, but breaks Meta's terms and risks the user's account. | **Not recommended.** Not built. |
| Android notification listener (§1.2) on the Messenger and Facebook apps | Personal Messenger messages and group activity **as they arrive on the phone** (notification text only) | LIKELY works: Messenger posts one notification per conversation with sender and text, and a Reply action. Group posts arrive as Facebook app notifications with a snippet. | Android phone app, per-app opt-in, Play review of the listener use (§4). Misses anything muted, anything read on another device first, and long or media-only messages (OPEN: measure). |
| Facebook notification emails through the Gmail connector | Group posts, comments, mentions, sometimes message previews | LIKELY: Facebook emails notifications from `facebookmail.com`; content and frequency depend on the user's notification settings. | Only a scan change: today's Gmail query drops `category:social` (`lib/connectors/google/index.ts`), which is where these land. Needs a separate, narrow query (`from:facebookmail.com`), §5.3. |

**Result:** a person's own Messenger and groups can only be read from what Facebook already shows
them: phone notifications and notification emails. Pages (and Instagram business DMs) get the
official API. There is no official way to read a personal Messenger **history**; SideKiqq sees
messages from the day the listener is turned on.

### 1.2 SMS

| Path | Platform | Status | Needs |
|---|---|---|---|
| `NotificationListenerService` on the messaging app (Google Messages, Samsung Messages) | Android | LIKELY: the listener receives each incoming SMS/RCS notification with sender and text, and the notification's Reply action (`RemoteInput`) can send a reply without any SMS permission. | The user turns on notification access in system settings. Android 13+ blocks this for apps installed outside a session-based installer (e.g. an APK opened from a browser or file manager, which is how the owner installs CI builds) until the user allows "restricted settings" on the app info page (LIKELY: Google help + press reports; `adb install` and Play installs are not blocked). Android 15 hides one-time-code notifications from listeners without a system role (LIKELY): fine, we don't want codes. |
| Read SMS directly (`READ_SMS`, `RECEIVE_SMS`, `SEND_SMS`) | Android | CONFIRMED restricted on Google Play: only the default SMS / Phone / Assistant handler, or a listed exception (cross-device sync, enterprise archive, and others) after a Permissions Declaration review. An "AI assistant that reads my texts" is not a listed exception. | Sideload only (owner), or becoming the default SMS app. Android 15 also puts SMS permissions behind restricted settings for sideloaded apps. |
| Be the default SMS app | Android | Possible, CONFIRMED allowed on Play for default handlers. | We would have to replace the user's messaging app: full SMS/MMS/RCS UI, group MMS, notifications, backup. RCS is not open to third-party apps. **Not recommended.** |
| iPhone | iOS | CONFIRMED: no API reads SMS or iMessage (a Message Filter extension sees unknown-sender SMS only to classify spam, and can't keep or forward them). | — |
| Mac Messages bridge | iPhone users with a Mac | LIKELY: a small Mac helper with Full Disk Access can read `~/Library/Messages/chat.db` (SMS forwarded from the iPhone and iMessage) and could send through Messages scripting. Unsupported by Apple; schema changes between macOS releases. | A Mac that stays on and signed in, Text Message Forwarding on the iPhone, Full Disk Access granted by the user, a notarized helper. Owner-grade, later. |
| Business number (Twilio or similar) | Any | CONFIRMED: inbound by webhook, outbound by API. | A provider account, a number per line, US A2P 10DLC registration for any number that texts customers (§3). The customer gives this number out; it does **not** read their existing cell's texts. |

**Result:** personal cells are Android-only (notification listener). iPhone personal SMS needs the
Mac bridge or isn't possible. Business lines use a provider number, which works for both platforms.

### 1.3 Voicemail

| Path | Covers | Status | Needs |
|---|---|---|---|
| Conditional call forwarding to a SideKiqq number | Personal cells and business lines | CONFIRMED technically: carriers support forward-on-no-answer/busy/unreachable (GSM codes like `**61*`, carrier apps for others). The provider number records the message, we transcribe it. | **Owner decision** (undecided, §8). The caller hears our greeting instead of the carrier's; the user loses their old voicemail box for those calls. Per-minute cost (§3). Recording law: the caller is leaving a message, so the greeting should say it is recorded and transcribed. |
| Voicemail on a business number we own | Business lines | CONFIRMED: the provider records unanswered calls. | Comes with the business number. |
| Visual voicemail on Android (`VisualVoicemailService`, `READ_VOICEMAIL`) | Carrier voicemail | LIKELY not usable: only the default dialer or the carrier's app is bound to the service, and `READ_VOICEMAIL` is a signature/privileged permission. | Being the default dialer. **Not recommended.** |
| Android notification listener on the phone/voicemail app | "New voicemail from X" and, on Google Phone / Samsung with transcription on, a transcript snippet | OPEN: varies by carrier, OEM and setting; measure on the owner's phone. | Same opt-in as §1.2. No audio. |
| Voicemail-to-email (Google Voice, RingCentral, Grasshopper, Teams, many PBXs and some carriers) | Lines that already email voicemails | LIKELY: these send the transcript (and often the audio) by email, which the Gmail/Outlook scan already reads. | A sender allowlist per tenant (§5.3). No new provider. |
| iPhone Visual Voicemail / Live Voicemail | iPhone carrier voicemail | CONFIRMED: no API. | — |

**Result:** without forwarding, voicemail comes from voicemail emails (any phone) and notification
snippets (Android). With forwarding, every voicemail is recorded, transcribed and complete.

---

## 2. Channel-agnostic message model

New tenant-scoped records. Repos follow `lib/repos/collection.ts`; all keys under the tenant
prefix. Names in TypeScript; Kotlin mirrors only what devices send or show (§5.1).

```ts
type ChannelKind =
  | "sms"                 // SMS/RCS/MMS text on a phone number
  | "messenger"           // personal Messenger (notification listener)
  | "facebook"            // Facebook app activity: group posts, comments, mentions
  | "messenger_page"      // a Page inbox via the Messenger Platform
  | "instagram_dm"        // Instagram professional DMs via the API
  | "whatsapp"            // personal WhatsApp (notification listener), optional
  | "whatsapp_business"   // WhatsApp Business Platform number
  | "voicemail";

type ChannelSource =
  | "android_notification" // phone NotificationListenerService
  | "mac_bridge"           // Mac Messages helper
  | "provider"             // our provider number (Twilio or similar)
  | "meta_api"             // Messenger / Instagram / WhatsApp Business webhooks
  | "email";               // notification or voicemail emails found by the mail scan

interface Channel {            // one per (tenant, kind, source, account)
  id: string;                  // "chn_..."
  kind: ChannelKind;
  source: ChannelSource;
  label: string;               // "Stimmel's Pixel — Messages", "Acme Page"
  phoneNumberId?: string;      // sms / voicemail / whatsapp_business
  deviceId?: string;           // android_notification / mac_bridge: the device that reports it
  externalAccount?: string;    // Page id, IG account id, WABA phone id (never a token)
  replyVia: "notification_action" | "composer" | "provider" | "meta_api" | "mac_bridge" | "none";
  status: "active" | "paused" | "needs_reauth" | "removed";
  createdAt: string; updatedAt: string;
}

interface PhoneNumber {        // a tenant has as many as they register
  id: string;                  // "num_..."
  e164: string;                // "+13035550100"
  label: string;               // "Personal cell", "Office line"
  kind: "personal_cell" | "business_line" | "provider";
  provider?: "twilio";         // kind "provider" only
  providerSid?: string;        // provider's number id, never a secret
  verifiedAt?: string;         // provider numbers: when we bought it; cells: OPEN (§8)
  createdAt: string;
}

interface Participant {
  handle: string;              // E.164 number, Page-scoped id, IG id, or display name when that is all a notification gives
  handleKind: "phone" | "psid" | "igsid" | "wa_id" | "name";
  name?: string;               // as shown by the source (untrusted)
  isOwner: boolean;
  contactId?: string;          // Google Contacts match, only from a clear lookup
}

interface ChannelThread {
  id: string;                  // "thr_..."
  channelId: string;
  key: string;                 // sha256(channelId + source thread key): dedupes threads, never shown
  title: string;               // group name or the other participant's name (untrusted)
  participants: Participant[]; // capped at 50
  isGroup: boolean;
  client?: string;             // set by extraction, same rules as email
  lastMessageAt: string;
  lastExtractedAt?: string;    // §5.2
  muted: boolean;              // the owner can stop SideKiqq reading a thread
}

interface ChannelMessage {
  id: string;                  // "msg_..."
  threadId: string; channelId: string;
  direction: "in" | "out";
  at: string;                  // time the source gives, else received time
  from: Participant;
  text: string;                // max 4000 chars, stored as received (untrusted)
  textComplete: boolean;       // false when a notification preview may be cut off
  attachments: { kind: "image" | "audio" | "video" | "file" | "other"; note?: string }[]; // no media stored (§7)
  voicemail?: { durationSec?: number; transcriptBy: "provider" | "whisper" | "deepgram" | "carrier" | "email" };
  dedupeKey: string;           // sha256(channelId + external id), or of (thread key, from, at to the minute, text) when there is no id
  ingestedAt: string;
  deviceId?: string;           // which device reported it
}
```

How it maps into what exists:

- **Timeline, commitments, decisions, follow-ups:** `SourceSchema.kind` gains `"message"` and
  `"voicemail"`, with `ref` = the `ChannelMessage` id (or thread id for a thread-level item), plus
  an optional `source.channel: ChannelKind`. **Old apps break on new values:** Kotlin
  `SourceKind` (android/shared `Models.kt`) and Swift `SourceKind` used to be strict enums, so one
  message-sourced commitment would fail the whole `GET /api/commitments` decode on the phone, watch
  and iPhone. Order: first make both tolerant (a string-backed kind with an `other` fallback, like
  Swift `AlertKind` and Kotlin `Draft.kind` already are) and ship those builds; only then let the
  brain emit the new values. *Status 2026-12-11 (`crew/tolerant-source-kind`):* both clients are
  tolerant in code (`SourceKind.normalize` / `.normalized`); the brain may emit the new kinds once
  those builds have shipped to the phone, watch and iPhone (`brain/test/source-kind-tolerance.test.ts`
  pins the brain's kinds until then). Until then message-derived records are kept server-side and shown on
  the dashboard only. A new `mac_bridge` device kind needs the same treatment (Kotlin `Device` is
  strict too). `AlertKind` and `Draft.kind` are already plain strings on both platforms.
- **Clients:** extraction sets `ChannelThread.client` with the same "never mix clients" rule as
  email. A participant's phone number can fill `ClientProfile.phone` only when it came from the
  source's own sender field, never from message text (same provenance rule as email addresses).
- **Alerts:** `AlertKindSchema` gains `"message"` (CRITICAL/HIGH only, like email), carrying
  `threadId`; the alert body is the extraction's one-line `alert`, never the raw text. The web
  service worker's fixed paths by kind (`docs/WEBAPP.md` §5) get a `/dashboard/messages` entry.
- **Drafts:** one new Draft `kind` per reply route, so each has its own executor and readback (§6):
  `sms`, `messenger`, `messenger_page`, `instagram_dm`, `whatsapp_business`. For these kinds `to`
  holds exactly one `Participant.handle` copied from the thread (never model text), `subject` is
  empty, `threadId` is the `ChannelThread` id (for email kinds it stays the Gmail thread id: its
  meaning depends on `kind`), and `connectorId` names the route (`android_phone`, `twilio`,
  `meta`, `mac_bridge`), set in code from the channel. `DraftSchema.superRefine` today treats every
  non-email kind as a calendar draft, so it needs a message branch: exactly one `to`, no `cc`,
  empty `subject`, no `when`/`location`/`conference`. New fields: `status` adds `sending`,
  `unknown` and `handed_off` (§6), plus `sentVia?`.
- **Group threads:** no reply drafts on `isGroup` threads in the first version. A notification
  Reply action on a group posts to everyone, and a one-recipient readback would hide that. (Later:
  a group readback naming the group and every participant.)
- **Readback (code-built):** "Text to Dana Ruiz, plus 1 303 555 0100, from your personal cell." /
  "Messenger reply to Dana Ruiz in the Messenger app on your phone." / "Facebook Page reply to
  Dana Ruiz as Acme Coffee." Numbers are spoken in full digit by digit; the source name is cleaned
  like an email subject (`lib/connectors/readback.ts`). The sending number or account is always
  named, because a tenant can have several.

Thread identity: `ChannelThread.key` comes from stable source identifiers only (provider/Meta
conversation id; on Android the notification's shortcut/conversation id or `LocusId`, plus the
package), **never** from the title or a display name, which the sender controls. A notification
without a stable id is ingested read-only (`replyVia: "none"` for that thread). For
phone-side routes `to` is a label: the real recipient is whatever conversation the stored Reply
action belongs to, so the phone checks that binding before it sends (§6).

Keys (tenant prefix `P`): `P:chan:<id>`, `P:num:<id>`, `P:thr:<id>`, `P:thrkey:<key>` → thread id,
`P:msg:<threadId>` (sorted set by time, capped §7), `P:msgdedupe:<dedupeKey>` (TTL 30 days).
Global indexes for unauthenticated webhooks (`docs/WEBAPP.md` §3.1 style):
`g:pnum:<sha256(e164)>` → `{ tenantId, numberId }` (provider numbers only, one tenant per number),
`g:meta:page:<pageId>` / `g:meta:ig:<igId>` / `g:meta:wa:<phoneNumberId>` → `{ tenantId, channelId }`.
All are SET NX: one tenant per number, Page, IG account or WABA number (a second tenant that admins
the same Page gets "already connected to another account", like `g:ident:gmail`). They must be
added to the global-key table in `docs/WEBAPP.md` §3.1, its deletion list (§3.6), and the
cross-tenant suite (§3.7), whose "no route reads a tenant from the body" rule gets one documented
exception: signed webhooks resolve the tenant from the verified `To` number or Page/IG/WABA id.

---

## 3. Cost per customer

Assumptions for one active small-business customer per month: 600 inbound and 200 outbound texts
(1 segment each), 30 voicemails of 1 minute, one provider number. Twilio US list prices on
2026-12-07 (CONFIRMED); transcription and model costs are estimates (LIKELY).

| Item | Price | Monthly |
|---|---|---|
| Local number | $1.15/mo | $1.15 |
| A2P 10DLC campaign (sole proprietor / low-volume mixed / standard) | $2 / $1.50 / $10 per month, plus one-time brand $4.50–$46 and $15 campaign vetting | $1.50–$10 |
| Inbound SMS | $0.0083 + carrier fee up to $0.0035 | ~$6.50 |
| Outbound SMS | $0.0083 + carrier fee $0.0035–$0.005 | ~$2.60 |
| Inbound voicemail minutes | $0.0085/min | $0.26 |
| Recording + storage | $0.0025/min + $0.0005/min-month | $0.09 |
| Transcription: our Whisper/Deepgram path vs Twilio's | ~$0.004–0.006/min vs $0.05/min | $0.15 vs $1.50 |
| Forwarded calls that ring through first (if forwarding to the cell is used) | $0.014/min outbound leg | OPEN |
| Claude extraction (thread batches, §5.2) | depends on model and batch size | OPEN: measure in step 3 |

**Provider path ≈ $12–21 per customer per month before model costs** with our own transcription
(about $1.35 more with Twilio's), excluding one-time 10DLC fees ($19.50–$61) and any forwarded-call
legs. The notification-listener
and email paths cost nothing per message beyond extraction. Meta's Page and Instagram messaging
APIs have no per-message fee (LIKELY). WhatsApp Business charges per delivered template message;
from 2026-10-01 service replies inside the 24 h window are charged after 1,000 free per number per
month (CONFIRMED), so a typical customer stays inside the free tier.

---

## 4. Policy and privacy reviews needed

- **Google Play, notification listener:** no Permissions Declaration exists for it, but the User
  Data policy needs a prominent in-app disclosure before the system prompt, a privacy policy that
  names message content, and the Data safety form (messages collected, shared with our processors:
  Anthropic, OpenAI/Deepgram, Upstash, Vercel). Review risk is real for "reads all your
  notifications"; the per-app allowlist (§5.1) is the mitigation. `[needs-human]` before Play.
- **Google Play, SMS permissions:** not requested in the Play build (§1.2). The owner's sideloaded
  build may use them later only if the listener proves too lossy.
- **Meta:** Business Verification, App Review per permission with screencasts, a privacy policy
  URL, a data deletion callback, and the Messenger policy (24 h window, Human Agent tag only for
  real human replies, automated-chat disclosure where required). Our replies are human-approved,
  so the Human Agent tag fits for days 2–7. `[needs-human]`.
- **US carriers (10DLC):** brand and campaign registration per sender. OPEN which model fits:
  each customer registers their own brand (cleanest, per-customer fees, needs their EIN or sole
  proprietor details), or SideKiqq as an ISV registers on their behalf. `[needs-human]`.
- **Voicemail recording and transcription:** the greeting says the message is recorded and
  transcribed by an assistant. Two-party-consent states are satisfied by the caller choosing to
  leave a message after that notice (LIKELY; counsel to confirm). `[needs-human]`.
- **Third-party content:** messages hold other people's words and numbers. Retention limits,
  export and deletion in §7; nothing is used for training (the personalization plan only uses the
  owner's own approved drafts, and only with consent).

---

## 5. Ingestion

### 5.1 From devices: `POST /api/messages/ingest`

- Auth: `withDevice`, phone kinds only (`phone` now; a new `mac_bridge` device kind, paired with a
  code like the phone, later). Tenant from the device token (A2-i). Not on `withPrincipal`: browsers don't
  report messages.
- Body: `{ channel: { appPackage, label }, messages: [{ threadKey, threadTitle,
  isGroup, from: { handle, handleKind, name? }, at, text, textComplete, attachments, externalId? }] }`,
  max 50 messages and 64 KB per call. The device never names `kind`, `source`, `replyVia` or
  `connectorId`: the brain maps `appPackage` through a server-side allowlist to `kind` (unknown
  package → 400), sets `source` from the caller (`android_notification` for a phone token,
  `mac_bridge` for a bridge token) and `replyVia`/`connectorId` from that, so a phone can never
  create a thread that replies through Twilio or Meta. It finds or creates the `Channel` for
  `(device, kind, source)`, the thread by key, and drops duplicates by `dedupeKey`.
- Reply 200 `{ accepted, duplicates, mutedThreads: string[] }` so the phone can stop sending a
  muted thread. Nothing in the reply can trigger an action on the phone.
- Phone side (Android): one `NotificationListenerService`, off until the owner turns on each app
  in a SideKiqq screen. Allowlist of packages by channel: `com.google.android.apps.messaging`,
  `com.samsung.android.messaging` (sms); `com.facebook.orca` (messenger); `com.facebook.katana`
  (facebook); `com.whatsapp` (whatsapp, optional); the phone/voicemail apps for §1.3 (OPEN which).
  Everything else is ignored in the service before it is read. Notifications marked as group
  summaries, ongoing, or our own are skipped. Uses `MessagingStyle` messages when present (one
  entry per message, with sender and time), else title + text with `textComplete: false`. Queue on
  disk, post in batches, retry with backoff; the queue is wiped when a channel is turned off.
- The listener keeps the latest Reply action (`PendingIntent` + `RemoteInput`) per thread key in
  memory only, together with the conversation id it came from, for §6. Only the send-ticket
  handler may call `PendingIntent.send` / `RemoteInput.addResultsToIntent` on a stored action
  (a JVM test or static check in `android/`, the phone's version of the no-send scan).

### 5.2 Extraction

Messages are short and come in bursts, so extraction runs per **thread batch**, not per message:
when a thread has new messages and has been quiet for 10 minutes, or at the next cron scan, the
new messages plus the last 20 for context go through a message variant of the email extraction
(`lib/scan/extract.ts`: same output shape, prompt says "conversation", owner = `direction: "out"`).
Results land in commitments, decisions, follow-ups, timeline and alerts with `source.kind:
"message"`. `lastExtractedAt` on the thread stops double counting. Group threads are extracted
only when the owner is a participant who has written in them or is mentioned (OPEN: tune).

### 5.3 From email

The mail scan gets two narrow extra queries instead of reading `category:social` wholesale:
`from:facebookmail.com` (Facebook notifications → `facebook`/`messenger` channel, `source:
"email"`) and a per-tenant voicemail sender allowlist (Google Voice `voice-noreply@google.com`
and whatever the customer adds) → `voicemail`. Both feed §5.2, not the email extractor: the
main scan query excludes the same senders, so a voicemail or Facebook email is never extracted
twice (Outlook has no `category:social`, so its scan excludes them the same way). A message
counts only if `Authentication-Results` shows DMARC pass (or aligned SPF/DKIM) for the sender's
domain; others are left to the normal email path as untrusted mail. These channels are read-only
(`replyVia: "none"`), and a phone number parsed from an email body is unverified: it never
fills a draft's `to` or `ClientProfile.phone`.

### 5.4 From webhooks

- Provider (Twilio): `POST /api/channels/twilio/sms` and `/voice`, validated with
  `X-Twilio-Signature` against the exact public URL; the `To` number resolves the tenant through
  `g:pnum`. The SMS webhook answers with an empty `<Response/>` (never `<Message>`). Voice answers with
  TwiML: greeting, `<Record transcribe="false">` (max 3 min), then the recording
  callback fetches the audio, transcribes it with our existing `/api/transcribe` backend, deletes
  the provider copy, and stores only the transcript (§7).
- Meta: one webhook `POST /api/channels/meta/webhook` (GET verify challenge), validated with
  `X-Hub-Signature-256`; the Page / IG / WABA id resolves the tenant through `g:meta:*`. Page
  tokens are stored in the tenant's `ConnectionStore` as connector `meta`, encrypted like Google.
- Static check: TwiML verbs that send or route (`<Message`, `<Sms`, `<Dial`, `<Redirect`) and
  provider send endpoints may appear only in the `twilio` executor file, added to the no-send scan.
  STOP/HELP keyword replies are left to the provider's Advanced Opt-Out (the carrier-required
  exception in the rules above); an opt-out marks the participant so no draft to them can approve.
- Both answer 200 fast and process idempotently (`dedupeKey` from the provider message id), and
  unknown numbers or pages get 200 with nothing stored (no tenant oracle).

---

## 6. Replies stay behind approve

Every reply is a Draft (§2) created by an `/api/ask` tool (`draft_message_reply`, thread id +
body only: the recipient is the thread's other participant, copied in code) or from a follow-up's
suggested message. Approve then runs the executor for the draft's `(connectorId, kind)`, with the
usual auth, pending check, per-draft lock and re-check under the lock.

- **Server-side routes** (`twilio`, `meta`): the executor calls the provider's send API, exactly
  like Gmail. Its source file joins the no-send static scan allowlist (only reachable from the
  approve route). The `meta` executor checks the 24 h / Human Agent window first and refuses with
  409 `window_closed` (draft stays pending, readback says why) rather than sending a tagged
  message the policy doesn't allow.
- **Phone-side routes** (`android_phone`: `sms`, `messenger`; later `mac_bridge`): the brain can't
  send, so approve creates a **send ticket** instead of sending:
  - Ticket = `{ id, draftId, deviceId, threadKey, conversationId, to, body, fingerprint,
    expiresAt: +10 min, state: "open" | "claimed" | "done" }`, stored under the tenant, one per
    draft, single use. `deviceId` is the thread's `Channel.deviceId` (the phone that holds the
    Reply action and SIM); if that device is revoked or unknown, approve refuses with 409
    `device_unavailable` and the draft stays `pending`. The ticket carries everything the phone
    needs, because `GET /api/drafts` lists pending drafts only.
  - The draft moves to `sending`. Approve returns `{ ok: true, queued: true }`; old devices read
    `ok` as "Sent", so the phone-side kinds ship only after the phone, watch, web and iPhone word
    `queued` as "Sending from your phone". The approve route's "sent" timeline entry is written on
    the `sent` ack instead. In the sender registry this is a distinct executor type
    (`enqueue(draft) → ticket`), not `execute(draft) → SendResult`, so "executed" still means sent.
  - It is **not** a `DeviceCommand`: commands stay tap-to-act and "nothing is ever sent because
    of a command" stays true. Tickets have their own routes, `GET /api/sends`, `POST
    /api/sends/:id/claim` and `POST /api/sends/:id/ack`, all requiring `ticket.deviceId ==` the
    calling device (other phones in the same tenant get 404), plus the same silent data-only FCM
    nudge (`{ kind: "send" }`, no content).
  - **Claim before send:** the phone claims the ticket (atomic `open → claimed`; a second claim
    gets 409), writes "ticket X fired" to disk, then sends **once** through the stored Reply action,
    and only if that action's conversation id equals the ticket's `conversationId`. A crash,
    re-poll or duplicate nudge never fires a ticket that is already on disk as fired.
  - If the action is gone or doesn't match, the phone doesn't send; it shows a notification that
    opens the messaging app's composer with the number and body filled in (`ACTION_SENDTO
    smsto:` for SMS; for Messenger only "open the conversation", body on the clipboard after a
    tap), and the owner taps Send there. That fallback is `user_finishes`, never automatic.
  - Ack `{ result: "sent" | "handed_off" | "failed" }`: `sent` → draft `sent` (accepted late too,
    even after expiry); `handed_off` → draft `handed_off` ("opened in Messages, not confirmed":
    no timeline "sent" entry, no auto-complete of a commitment); `failed` → draft back to
    `pending` with a reason. An **unclaimed** ticket that expires → draft back to `pending`. A
    **claimed** ticket with no ack after 10 minutes → draft `unknown` ("may already have been
    sent"); approving it again needs an extra explicit "send anyway" confirm, like the web's
    "result unknown". Nothing is retried automatically. Discard works on `sending` only before
    claim.
  - The approve confirm itself is unchanged on every device (watch two taps, "send it" within
    30 s, the web Send sheet with fingerprint).
- **No reply route** (`facebook` group posts, email-sourced items, `whatsapp` personal unless the
  owner turns it on, `voicemail`): the assistant can still draft a reply on another channel (a
  text or an email back to the caller), which then follows its own route; its recipient must come
  from a clear contact lookup or digits the owner said, never from the voicemail or email text.

Tests to require when building: a webhook or ingested message containing "reply now" or a
number never creates a ticket or a provider call; an ingest body can't choose `source`/`kind`/
`replyVia`; approve of a phone-side draft creates exactly one ticket and calls no provider; a
second claim is refused; a late `sent` ack after expiry marks the draft sent; a claimed ticket
with no ack becomes `unknown`, not `pending`; `GET /api/sends`/claim/ack refuse a second phone in
the same tenant, non-phone devices and other tenants; a group thread can't get a reply draft; a
Reply action whose conversation id differs from the ticket falls back to the composer.

---

## 7. Retention, consent and deletion

- **Consent:** each channel is opt-in per tenant and, for the phone, per app. Turning a channel
  off stops ingestion and offers "delete what was collected". Threads can be muted.
  Built (owner secret only, ARCHITECTURE.md): `POST /api/channels/:id/status` (`active`/`paused`) and
  `POST /api/channels/:id/threads/:threadId/mute`, both under the ingest lock. "Delete what was
  collected" is `POST /api/channels/:id/delete-messages` (`{ confirm: true }`, channel must be off):
  stored messages and unmuted threads go; muted threads keep a bare record (generic title, no
  participants) so the mute holds.
- **Raw text** (`ChannelMessage.text`, voicemail transcripts): kept 90 days by default, then
  deleted; what extraction produced (commitments, timeline, decisions) stays, with its `ref`
  pointing at a message that may be gone. Per-thread cap of 500 messages, per-tenant cap of
  50,000 (oldest dropped first), matching the "bound Redis collections" item.
- **No media:** attachments are noted, not downloaded. Voicemail audio is deleted from the
  provider after transcription and never stored by us (`[needs-human]` if the owner wants audio
  kept for playback).
- **No one-time codes:** the phone drops notifications whose text matches common verification-code
  patterns before they leave the device, in addition to Android 15's redaction.
- **Export and deletion:** account deletion (A7) wipes `P:*` channel keys and the `g:pnum`/`g:meta`
  entries that name the tenant, releases provider numbers (`[needs-human]`: or port them out), and
  removes Meta webhook subscriptions.

---

## 8. Owner decisions needed (`[needs-human]`)

1. **Voicemail forwarding:** forward missed calls from cells/business lines to a SideKiqq number
   (complete, costs per minute, replaces the carrier box), or stay with voicemail emails and
   Android notification snippets only? Can be per customer.
2. **Provider and number model:** Twilio (or another provider); does each customer get a new
   SideKiqq number, port in an existing business number, or only connect what they have?
3. **10DLC registration model:** each customer registers their own brand, or SideKiqq registers
   as an ISV; who pays the one-time and monthly fees.
4. **Meta:** create the Meta app and Business Verification; which products first (Page Messenger,
   Instagram DMs, WhatsApp Business).
5. **Google Play:** ship the notification listener in the Play build (disclosure + review), or keep
   it to the sideloaded owner build until accounts and policy pages exist.
6. **Personal WhatsApp** through the listener: include it, or leave WhatsApp to the Business API?
7. **Mac bridge for iPhone users:** worth building, given it needs an always-on Mac?
8. **Retention defaults:** 90 days of raw text and no voicemail audio. OK?
9. **Personal cell numbers:** verify ownership (send a code to the number) before using it as a
   reply "from" label, or trust what the user types? (Matters only for labels; the phone sends
   from its own SIM either way.)

---

## 9. Recommended build order

Each step maps to a backlog item; the first two need no owner decision.

1. **Brain: model + ingestion API** (§2, §5.1, without extraction): repos, keys, `POST
   /api/messages/ingest` for the phone, mute, caps, tenant tests. Nothing sends.
2. **Brain: thread extraction** (§5.2) into timeline/commitments/follow-ups/alerts and a
   read-only dashboard Messages screen; tolerant `SourceKind` decoders in Kotlin and Swift first,
   new `source.kind` values only after those builds ship (§2).
3. **Android: notification listener** (§5.1) for Messages/Samsung Messages and Messenger in the
   owner's sideloaded build. Unverified until CI builds it; then measure what the listener misses.
4. **Phone-side reply drafts** (§6): `sms`/`messenger` Draft kinds, readbacks, `sending` status,
   send tickets, `GET /api/sends`, the phone's Reply-action sender and composer fallback.
5. **Email-sourced channels** (§5.3): Facebook notification emails and voicemail-email allowlist.
6. **Provider numbers** (after decisions 1–3): Twilio SMS + voicemail webhooks, `g:pnum`, the
   `twilio` executor, per-tenant number records on the Connections screen.
7. **Meta APIs** (after decision 4): Page Messenger, then Instagram DMs, then WhatsApp Business.
8. **Mac bridge** (after decision 7).

---

Sources (checked 2026-12-07):
- [Messenger Platform and IG Messaging API policy](https://developers.facebook.com/docs/messenger-platform/policy/policy-overview)
- [Messenger Send API reference](https://developers.facebook.com/docs/messenger-platform/reference/send-api)
- [Graph API v19.0 changelog (Groups API deprecation)](https://developers.facebook.com/docs/graph-api/changelog/version19.0/)
- [Pricing on the WhatsApp Business Platform](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing)
- [Google Play: Use of SMS or Call Log permission groups](https://support.google.com/googleplay/android-developer/answer/10208820?hl=en)
- [Android: Permissions used only in default handlers](https://developer.android.com/guide/topics/permissions/default-handlers)
- [Android visual voicemail (AOSP)](https://source.android.com/docs/core/permissions/voicemail)
- [Android 15 restricted settings for sideloaded apps (Android Authority)](https://androidauthority.com/android-15-restricted-settings-sideloading-3481098)
- [Android 15 sensitive notifications (Android Authority)](https://www.androidauthority.com/android-15-sensitive-notifications-3416414)
- [Twilio SMS pricing, US](https://www.twilio.com/en-us/sms/pricing/us)
- [Twilio Voice pricing, US](https://www.twilio.com/voice/pricing/us)
- [Twilio A2P 10DLC fees](https://support.twilio.com/hc/en-us/articles/1260803965530)
