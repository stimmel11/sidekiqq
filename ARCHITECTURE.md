# SideKiqq — Wearable AI Executive Assistant

One cloud "brain" plus three wearable surfaces and a desktop robot (Reachy Mini). Every device is a thin client:
it captures a voice request (or shows a glanceable summary) and the brain does
the thinking.

```
 [Medallion] --BLE audio--> [Phone companion] <--Wearable Data Layer--> [Galaxy Watch]
                               |    \
                               |     \--Jetpack Projected (audio)--> [Galaxy Glasses]
                               v
                     HTTPS  [SideKiqq Brain on Vercel] <--HTTPS (polls /api/alerts)-- [Reachy Mini desktop robot]
                               |-- Claude API (EA operating rules)
                               |-- Gmail / Google Calendar / Google Drive (OAuth)
                               |-- Outlook / Microsoft 365 mail, read-only (OAuth, optional)
                               |-- Upstash Redis (commitments, open loops, clients, timeline)
                               \-- FCM push (proactive alerts)
```

## Repo layout
```
/brain      Next.js 15 (App Router) + TypeScript, deployed to Vercel
/android    Gradle multi-module project
  /shared   Kotlin API client + models (used by phone and watch)
  /phone    Phone companion app (also hosts the Galaxy Glasses experience)
  /watch    Wear OS app for Galaxy Watch
/medallion  ESP32-S3 firmware (PlatformIO, Arduino framework) + hardware guide
/reachy     Reachy Mini app (Python package `sidekiqq_reachy`, published as a Hugging Face Space)
```

## Brain API contract (all JSON, all require `Authorization: Bearer <device token>`)

Exception (web app slices 2c-i, 2c-ii-a, 3b-i, 3b-ii and 4, `withPrincipal`): `GET /api/drafts`, `POST /api/drafts/:id/approve`,
`POST /api/drafts/:id/discard`, `POST /api/ask`, `POST /api/transcribe`, `POST /api/speak`, `GET /api/commitments`,
`POST /api/commitments/:id/complete`, `GET /api/commands`, `POST /api/commands/:id/ack`, `POST /api/devices/register`, `DELETE /api/devices/register` and `GET /api/alerts` also accept the owner's dashboard session cookie when no `Authorization` header
is sent (any `Authorization` header means a device token only; a bad one is 401, never a cookie fallback). A
session write must be same-origin: `Sec-Fetch-Site: same-origin` and/or `Origin` equal to the brain's origin (or the configured `APP_URL` origin);
both headers missing, or either one cross-site, is 403 `cross_site`. The session acts as that browser's own `web`
device (one per sign-in, named from the User-Agent, e.g. "Chrome on Android"; signing out or revoking that device makes
its cookie 401 on these routes) ("approved on web"), so `/api/ask` with a session accepts only `"device": "web"` (400 `device_mismatch`).
`POST /api/commands` stays device-token only.

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | /api/ask | `{ "text": string, "device": "watch"\|"glasses"\|"medallion"\|"phone"\|"reachy"\|"web", "conversationId"?: string }` | `{ "reply": string, "spoken": string, "conversationId": string, "actions": Action[] }`. `device` must be the caller's own kind; a `phone` token may also send `medallion`, `glasses` or `watch` (it relays for them, and a watch set up from the phone shares its token). Anything else is 400 `device_mismatch` |
| POST | /api/transcribe | raw audio body, `Content-Type: audio/wav` (16 kHz mono 16-bit PCM) | `{ "text": string }` |
| GET | /api/brief?kind=daily\|eod\|weekly | – | `Brief` |
| GET | /api/top5 | – | `{ "items": TopItem[], "updatedAt": string }` |
| GET | /api/followups | – | `{ "items": FollowUp[] }` |
| GET | /api/commitments?status=open\|overdue\|all | – | `{ "items": Commitment[] }` |
| POST | /api/commitments/:id/complete | – | `{ "ok": true }` |
| GET | /api/drafts | – | `{ "items": DraftItem[] }` — pending drafts awaiting approval. Speak or show `readback` before asking for confirmation. Calendar drafts whose start has passed are marked discarded and not listed |
| POST | /api/drafts/:id/approve | – (device token); `{ "confirmation": string }` (session: `draftFingerprint` of what the confirm dialog showed, `lib/confirmation.ts`) | `{ "ok": true, "warning"?: string }` (`warning`: sent, but not exactly as read back, e.g. "no Meet link"; show/speak it) — the ONLY path that sends a message, and only after user approval. 409 `not_pending` / `in_progress`, 409 `changed_in_provider` (To/Cc/Bcc/Subject edited in Gmail since the read-back; marked discarded, nothing sent), 410 `gone` (the provider draft is gone; marked discarded), 410 `expired` (a calendar invite whose start time has passed; marked discarded), 422 `unsupported_kind` (no executor for this kind yet), `no_provider_draft` (email) or `invalid_draft` (other kinds), 422 `provider_refused` (the provider definitely refused it, e.g. missing calendar permission; still pending); session only: 400 `confirmation_required` (missing/malformed), 409 `changed` (fingerprint doesn't match the draft re-read under the send lock; still pending), 403 `cross_site`; nothing is sent on any error |
| POST | /api/drafts/:id/discard | – | `{ "ok": true }` — marks a pending draft discarded. Never sends |
| GET | /api/alerts?since=<cursor>&limit=<1..100> | – | `{ "items": Alert[], "cursor": string, "more": boolean }` — the proactive alerts that FCM pushes carry, for devices without FCM. Oldest first; no `since` = last 24 h; `more` = call again now. Also accepts the dashboard session (`withPrincipal`), so the web app can poll it every 60 s while open |
| POST | /api/speak | `{ "text": string (<= SPEAK_MAX_CHARS, default 1000), "voice"?: "alloy"\|"ash"\|"ballad"\|"coral"\|"echo"\|"fable"\|"nova"\|"onyx"\|"sage"\|"shimmer"\|"verse" }` | `audio/wav` bytes: PCM 16-bit LE, mono, 24 kHz (rate also in `X-Sample-Rate`). 413 if text is too long |
| POST | /api/commands | `CreateCommandRequest` | `201 { "command": DeviceCommand, "deviceId": string, "device": DeviceKind }`. Queues a command started on this device to run on another. 400 bad fields/URL/number, 404 unknown `target.deviceId`, 409 no device that can run it (`no_target_device`, `wrong_target`), 429 `queue_full` |
| GET | /api/commands?limit=<1..50> | – | `{ "items": DeviceCommand[] }` — this device's pending, unexpired commands, oldest first. A command stays listed until acked or expired, so dedupe by `id` |
| POST | /api/commands/:id/ack | `{ "result": "opened"\|"dismissed"\|"failed" }` | `{ "ok": true }`. Target device only (others get 404). Same result again is a no-op; a different one is 409; `opened` after `expiresAt` is 410 |
| POST | /api/messages/ingest | `IngestMessagesRequest` | `{ "accepted": number, "duplicates": number, "mutedThreads": string[] }`. Phone tokens only (403 `wrong_device_kind` otherwise; never the dashboard session). A phone reports messages it could read from allowlisted apps' notifications (`docs/CHANNELS.md` §5.1); the brain stores them under the token's tenant. The device names only `channel.appPackage`: the brain maps it to the channel kind and reply route (`com.google.android.apps.messaging`/`com.samsung.android.messaging` → `sms`, `com.facebook.orca` → `messenger`, `com.facebook.katana` → `facebook`, read-only; anything else 400 `unknown_app`). Max 50 messages and 64 KB (413 `too_large`). Threads are identified by `threadKey` only, never the title. Dedupe by `externalId`, else thread + direction + sender + minute + text (repeats count as `duplicates`). Text over 4000 chars is cut and marked incomplete; a time > 5 min ahead is stored as now; messages older than 90 days are dropped (not counted). `mutedThreads` = the `threadKey`s in this call the owner muted (not stored; stop sending them). 409 `channel_off` (the owner paused/removed this app's channel), 429 `busy` (another upload for this account is running; retry with backoff). Stores only: nothing is sent or extracted, and nothing in the reply asks the phone to act |
| POST | /api/devices/register | `{ "transport"?: "fcm", "fcmToken": string, "device": string }` (native apps; `transport` defaults to `"fcm"`), or `{ "transport": "webpush", "subscription": { "endpoint": string, "keys": { "p256dh": string, "auth": string } } }` (`web` devices only; the service worker's `pushsubscriptionchange` adds `"replaces": string`, the old endpoint) | `{ "ok": true }`. 400 `transport_not_allowed` (webpush from a non-`web` device, or FCM from a `web` device); 400 if the endpoint is not `https` on a browser push service (`fcm.googleapis.com`, `updates.push.services.mozilla.com`, `*.push.apple.com`, `*.notify.windows.com`; no credentials or port); 503 `webpush_disabled` (VAPID not configured); 409 `not_subscribed` when `replaces` is set but this device doesn't hold that endpoint (and the push service didn't just report it gone with 404/410); a replay onto the endpoint the device already holds is a 200 refresh. A rotation never turns alerts on. A subscription belongs to one device; registering it elsewhere moves it |
| DELETE | /api/devices/register | – | `{ "ok": true }`. Turns alerts off for the calling browser: forgets its Web Push subscription (idempotent; works with VAPID unset). `web` devices only (400 `transport_not_allowed` otherwise); native apps never call it |
| POST | /api/cron/scan | (Vercel Cron, secret header) | scans the connected mailbox (Gmail, or Outlook when Gmail can't be read), extracts commitments, pushes alerts |

`spoken` is a short (<= 2 sentences) version of `reply` for watch TTS and glasses audio.

Drafts: every action the owner must confirm is a stored Draft (`docs/CONNECTORS.md` §5). `kind: "email"` and
`kind: "calendar_invite"` (from the `/api/ask` tool `create_calendar_invite`, optionally with a Google Meet link) are
created and approvable; approving an invite inserts the event on the owner's Google Calendar and Google emails every
attendee. `calendar_hold` is modelled only (422 `unsupported_kind`). Devices word their confirm step by kind
(`Action.draftKind` / `DraftItem.kind`) and never offer to approve a kind they don't know. The stored record also has `status`, `connectorId` (absent = `"google"`), `providerDraftId`
(replaces `gmailDraftId`), `providerMessageId` (replaces `gmailMessageId`), `threadId`, `followupId` and `sentAt`;
records written before these fields existed are upgraded on read, so old pending drafts still list and approve.
Recipients are strict bare ASCII addresses (`name@example.com`, IDN only as `xn--` punycode; no display names,
lists or groups), at most 5 To and 5 Cc.

Pairing / owner endpoints (not device-token auth):

| Method | Path | Auth | Body → Returns |
|---|---|---|---|
| POST | /api/devices/pair-code | owner secret header, or the dashboard session cookie (fail-closed same-origin: `Origin`/`Sec-Fetch-Site` must say same-origin, 403 `cross_site`); never a device token | `{ "label"?: string }` → `{ "code": "123456", "expiresAt": string, "ttlSeconds": number }`. The code joins the caller's own tenant (taken from the credential only) |
| POST | /api/devices/pair | none (one-time code, rate-limited per IP) | `{ "code": string, "device": "watch"\|"glasses"\|"medallion"\|"phone"\|"reachy", "name"?: string }` (`web` is refused with 400: browsers never pair) → `{ "token": string, "deviceId": string, "device": string }` |
| GET | /api/devices | owner secret header | → `{ "items": DeviceSummary[] }`: the live (not revoked) devices, latest activity first. `DeviceSummary` = `{ "id": string, "kind": DeviceKind, "name"?: string, "createdAt": string, "lastSeenAt"?: string, "alerts": boolean }` (`alerts` = it holds an FCM token or a Web Push subscription). Never a token, token hash or push endpoint |
| POST | /api/devices/:id/revoke | owner secret header | no body → `{ "ok": true, "sessionEnded"?: boolean }`. Cuts off a lost device: its token is 401 from then on and it gets no more alerts or command nudges. For a `web` device it also deletes the Web Push subscription and ends the dashboard sign-in behind it (pages, server actions and API); `sessionEnded` is always there for a `web` device and never for other kinds; `false` means that sign-in wasn't on record, so rotate `SESSION_SECRET` to be sure. Repeatable; 404 `not_found` for an unknown id. A watch set up from the phone shares the phone's token, so revoking the phone cuts off that watch too. A phone's app and a browser signed in on the same phone are two devices: revoke both. A pairing code made on the lost device still works until it expires (10 min by default), so list the devices again after that |
| POST | /api/invites | owner secret header | `{ "note"?: string (≤64), "ttlDays"?: 1..30 (default 7) }` → `{ "code": "XXXX-XXXX-XXXX", "expiresAt": string, "ttlSeconds": number, "signupMode": "invite"\|"open" }`. A single-use invite for invite-only sign-up (docs/WEBAPP.md §3.3): it allows one new account to be created through "Create an account with Google" on the login page (`CUSTOMER_SIGNUP=on`, consumed at the Google callback), names no tenant and opens nothing else. Only its hash is stored (`g:invite`). Codes are Crockford base32; case, spaces and dashes are ignored on entry. Unknown fields or out-of-range values → 400; a body over 4 KB → 413. The note is owner-only bookkeeping (no customer personal data) |
| DELETE | /api/invites | owner secret header | `{ "code": string }` → `{ "revoked": boolean }` (`false` = already used, expired or revoked). Repeatable. A string that can't be an invite code → 400 `invalid_code` |
| GET | /api/connections | owner secret header or dashboard session | → `{ "items": Connection[] }` |
| POST | /api/connections/:connectorId/connect | owner secret header or dashboard session | → `{ "url": string, "expiresAt": string }` (single-use 5-min link; `GET` on it starts the provider sign-in for the tenant that minted it). The old `/api/google/connect` alias was removed in A2-iii |
| GET | /api/connections/:connectorId/callback | none (single-use OAuth `state` + PKCE; the state's global entry names the tenant and connector) | redirects to `/dashboard/connections?connect=<code>`. `/api/google/callback` (Google's registered redirect URI) works the same way and shows a small page |
| POST | /api/connections/:connectorId/disconnect | owner secret header or dashboard session | → `{ "ok": true, "revoked": boolean }` (provider revoke is best effort; the stored sign-in is always deleted) |
| POST | /api/connections/:connectorId/capabilities | owner secret header or dashboard session | `{ "enabled": CapabilityId[] }` → `Connection`. Only that connector's own capabilities; tiers are fixed in code |
| GET | /api/channels | owner secret header | → `{ "items": ChannelSummary[] }`: the owner tenant's message channels (`docs/CHANNELS.md` §2), oldest first. `ChannelSummary` = `{ "id": string, "kind": ChannelKind, "label": string, "status": "active"\|"paused"\|"needs_reauth"\|"removed", "replyVia": string, "deviceId"?: string, "createdAt": string, "updatedAt": string }` |
| POST | /api/channels/:id/status | owner secret header | `{ "status": "active"\|"paused" }` → `{ "channel": ChannelSummary }`. Paused: the phone's uploads for that channel get 409 `channel_off`; stored messages are kept. Same status = no-op. A `removed`/`needs_reauth` channel → 409 `channel_locked`; unknown id 404. Taken under the tenant's ingest lock (429 `busy` while an upload runs; retry) |
| GET | /api/channels/:id/threads | owner secret header | → `{ "items": ThreadSummary[] }`, most recent message first. `ThreadSummary` = `{ "id": string, "channelId": string, "title": string, "isGroup": boolean, "muted": boolean, "lastMessageAt": string, "messageCount": number, "createdAt": string }` (no participant list, source keys or text; `title` may be a sender's number when the source gave no name); unknown channel 404 |
| POST | /api/channels/:id/threads/:threadId/mute | owner secret header | `{ "muted": boolean }` → `{ "thread": ThreadSummary }`. Muted: new messages of that thread are not stored and the phone gets its `threadKey` in `mutedThreads`; stored messages are kept. Same value = no-op; a thread of another channel 404; ingest lock as above (429 `busy`). None of these channel controls sends anything |
| POST | /api/channels/:id/delete-messages | owner secret header | `{ "confirm": true }` (literal; anything else 400) → `{ "channel": ChannelSummary, "deletedMessages": number, "deletedThreads": number, "keptMutedThreads": number }`. "Delete what was collected" (`docs/CHANNELS.md` §7) for a channel that is not `active` (409 `channel_active`: pause it first): deletes every stored message of its threads and the unmuted threads (record + source-key index); a muted thread keeps a bare record (title "Muted conversation", no participants, `messageCount` 0) so the mute still holds if the channel is turned back on. The channel record and its status stay; dedupe hashes expire on their own (30 d); what extraction produced is kept. Ingest lock as above (429 `busy`), refreshed per thread (a lost lock stops the call with 429 `busy`); the status is re-checked per thread, so a channel switched back on midway stops with 409 `channel_active`; a re-run finishes either. A repeat deletes nothing more (`deletedMessages`/`deletedThreads` 0; `keptMutedThreads` still counts the bare muted records). Never sends anything |
| GET / POST | /api/connector-requests | owner secret header | "Request a connector" log, see `docs/CONNECTOR_REQUESTS.md`. Logging a request builds, connects and enables nothing. Reads the platform queue `g:connreq`: every tenant's requests, each row with `tenant` (`sha256(tenantId)` or `null`) and `fromOwner` |
| PATCH | /api/connector-requests/:id | owner secret header | `{ "status"?, "prUrl"?, "note"? }` → `{ "request" }` (owner bookkeeping only) |

Device tokens are never accepted on `/api/connections*` (a device token plus a session cookie is refused too), nor on `GET /api/devices`,
`/api/devices/:id/revoke` and all `/api/channels` owner routes (list, threads, on/off, mute, delete-messages), which take the owner secret only (no session cookie). `Connection`
is defined in `docs/CONNECTORS.md` §9. Devices get no connector endpoints.

Push (FCM) messages are **data-only**: `title`, `body`, `kind` ("email"\|"commitment_overdue"\|"connection_needs_reauth"), optional
`importance`, `client`, `messageId`, `threadId`, `commitmentId`. The phone builds the notification itself.
One more FCM data message is **not an alert**: the command nudge `{ "kind": "command", "commandId": string }`, with
no `title`/`body`, sent only to the target device of a newly queued command (see Device commands). Clients must check
`kind` first and never show, relay or log it as an alert.
Every alert is also written to a 7-day alert log (`lib/push/alerts.ts` → `deliverAlert`), so `GET /api/alerts`
returns exactly the same title/body/data as the FCM push (and as the Web Push one while "Alerts hide content" is off).
Web Push (browsers, `web` devices; `lib/push/web-alerts.ts`): every alert also goes to each subscribed `web` device as
an encrypted VAPID push with the JSON payload `{ title, body, kind?, importance?, messageId?, threadId?, commitmentId? }`
(no `client`, no draft content, no URLs), TTL 24 h, `Urgency: high` for CRITICAL. The service worker always shows a
notification (no silent web pushes, so the command nudge never goes to browsers) with no actions; a tap opens a fixed
dashboard path chosen by `kind`. 404/410 clear the subscription, 429 backs that endpoint off for Retry-After, other
errors keep it.
With the account's "Alerts hide content" setting on (`<prefix>:settings:alerts`, set from the Devices screen; an
unreadable setting counts as on), the Web Push payload is only `{ title: "SideKiqq", body: "You have a new alert. Open
SideKiqq to see it.", kind?, importance? }`, with no ids. FCM and the alert log are unchanged.

### Models (TypeScript names; Kotlin mirrors them in /android/shared)
```ts
type Importance = "CRITICAL"|"HIGH"|"MEDIUM"|"LOW"|"FYI";
type Confidence = "CONFIRMED"|"LIKELY"|"INFERRED"|"UNKNOWN";
interface Commitment { id; who: string; what: string; madeAt: string; dueAt?: string;
  dueInferred: boolean; status: "open"|"done"|"overdue"; client?: string; project?: string;
  source: { kind: "email"|"meeting"|"voice" /* clients keep unknown kinds as sent and show the item (normalize to "other" for display); "message"/"voicemail" are reserved for channels and not emitted until tolerant apps ship (docs/CHANNELS.md §2) */; ref?: string }; confidence: Confidence; }
interface FollowUp { id; person: string; client?: string; reason: string; daysQuiet?: number;
  importance: Importance; suggestedMessage?: string; draftId?: string; }
interface TopItem { id; title: string; why: string; importance: Importance; dueAt?: string; }
interface Action { type: "draft_created"|"commitment_added"|"event_proposed"; id: string;
  summary: string /* for draft_created: the draft's `readback` */;
  draftKind?: DraftKind /* draft_created only; absent from older brains = "email" */; }
type DraftKind = "email"|"calendar_invite"|"calendar_hold";  // clients must not offer to approve kinds they don't know
interface DraftItem { id: string; kind: DraftKind /* absent from older brains = "email" */;
  to: string[] /* recipients, or attendees for calendar_invite; empty for calendar_hold */; cc: string[];
  subject: string /* or event title */; body: string /* or event description */;
  readback: string /* ONE sentence (<= 1000 chars), built by the brain in code, never by the model: kind, every
                      address in full, the time for calendar kinds, "with a Google Meet link" for invites that add
                      one, then "with the subject: <subject>." (invites: "with the title: <title>", then ", and the
                      location: <location>." when set; both cleaned of addresses/format characters). Absent from
                      older brains. Speak any body excerpt after it behind an explicit marker ("Message begins:") */;
  when?: { start: string; end: string } /* calendar kinds only */;
  location?: string /* calendar kinds only */; conference?: "meet" | "zoom" /* calendar_invite only: Meet link, or a Zoom room made at approve time, added when sent */;
  client?: string; createdAt: string; }
interface Brief { kind; generatedAt; sections: { title: string; items: string[] }[]; top5: TopItem[]; }
type DeviceKind = "watch"|"glasses"|"medallion"|"phone"|"reachy"|"web"
  /* "web" = a signed-in browser (dashboard / web app, docs/WEBAPP.md §6.3): created server-side, never
     paired with a code; a target for `open_url`/`call_contact` only when no phone is paired or when picked explicitly.
     Clients must tolerate it in `from` and timelines. */;
interface Alert { id: string /* sequence no. = cursor */; at: string; title: string; body: string;
  kind: "email"|"commitment_overdue"|"connection_needs_reauth" /* clients show unknown kinds as plain alerts */;
  importance?: Importance; priority: "high"|"normal";
  client?: string; messageId?: string; threadId?: string; commitmentId?: string; }
type CommandKind = "open_url"|"call_contact"|"reachy_wake"|"reachy_start";   // clients must ignore kinds they don't know
interface DeviceCommand { id: string; at: string; expiresAt: string /* at + 15 min */; kind: CommandKind;
  label: string /* built by the brain; shown before the owner taps */; from: DeviceKind;
  url?: string /* open_url */; number?: string; name?: string; app?: "phone"|"whatsapp" /* call_contact */;
  activity?: "chat"|"brief"|"dance"|"game" /* reachy_wake; reachy_start: chat|brief|dance */; }
interface CreateCommandRequest { kind: CommandKind; target?: { deviceId?: string; device?: DeviceKind } /* one, not both (400) */;
  url?: string; number?: string; name?: string; app?: "phone"|"whatsapp"; activity?: "chat"|"brief"|"dance"|"game"; }
interface IngestMessagesRequest { channel: { appPackage: string /* Android package, server allowlist */; label?: string /* <= 100 */ };
  messages: IngestMessage[] /* 1..50, body <= 64 KB */; }
interface IngestMessage { threadKey: string /* source's stable conversation id, never the title; <= 256 */;
  threadTitle?: string /* stored up to 200; empty keeps the known title */; isGroup?: boolean /* sticky once true */; direction?: "in"|"out" /* "out" = the owner's own message; default "in" */;
  from: { handle: string; handleKind: "phone"|"name" /* a "phone" that isn't number-shaped is stored as "name" */; name?: string };
  at: string /* ISO-8601 with offset */; text: string /* stored up to 4000 chars, untrusted */; textComplete: boolean;
  attachments?: { kind: "image"|"audio"|"video"|"file"|"other"; note?: string }[] /* noted, never uploaded; <= 10 */;
  externalId?: string /* source message id, for dedupe */; }
```

### Device commands (task layer + device routing)
A command is started on one device and runs on another ("call Dana" said to the watch opens the dialer on the phone).
Every command is a **hand-off** (`user_finishes` in `docs/CONNECTORS.md`): the target shows `label` and acts only after
the owner taps. Devices never auto-launch a command, dial with `ACTION_DIAL` (never `ACTION_CALL`), and nothing is ever
sent because of a command; messages still go only through `/api/drafts/:id/approve`.
- Targets: `open_url` and `call_contact` → `phone`, else `web` (a signed-in browser, docs/WEBAPP.md §7); `reachy_start` →
  `phone` only (an https page can't reach the robot's LAN daemon); `reachy_wake` → `reachy`. Default is the most recently
  seen non-revoked device of the first kind in that order that has one (any phone beats a browser); `target.device` or
  `target.deviceId` picks one. A `web` target gets no FCM nudge: the dashboard reads `GET /api/commands` every 15 s while
  visible (and on focus), re-checks the fields in the browser (`lib/commands/links.ts`), builds `tel:` / `https://wa.me/`
  / the https link from them (never from `label`), and opens nothing until the owner taps; the tap acks `opened`.
- `open_url`: `https` only, no credentials or port, host on a code allowlist (`meet.google.com`, `zoom.us` and its
  subdomains, `www.kroger.com`, `www.kingsoopers.com`).
- `call_contact`: digits with optional `+ ( ) . -` and spaces, 3–15 digits; `*`, `#`, `,` and `;` are rejected (no
  MMI/USSD codes or post-dial digits). WhatsApp needs a leading `+`. Short codes such as 911 are accepted: the owner
  still taps Call in the dialer. `name` loses digits, `+` and brackets so it can't carry a fake number; devices show
  `number` on its own line, not only inside `label`.
- `reachy_start`: activity `chat` (default), `brief` or `dance` (no `game` until Reachy has one), no other fields.
  The brain can't reach the robot's LAN, so the phone runs it: on the owner's tap of Start it does the Reachy card
  flow (daemon `current-app-status`, `start-app/sidekiqq_reachy/no-evict` if needed, then its own `reachy_wake`
  via `POST /api/commands`) and acks `opened` only once the wake is queued, `failed` otherwise. From `/api/ask` the
  tool `start_reachy` queues it ("start up Reachy and let's dance"), one per request, audited as
  `device.reachy_start` / `user_finishes`, with the same silent nudge.
- Liveness: a device treats a command as live only while `GET /api/commands` returns it. An `opened` ack is accepted up
  to 60 s after `expiresAt` (a tap made in time, acked late); after that it is 410 and purely informational.
- `POST /api/commands` is the owner-device path. "Call Dana on my phone" said to any device goes through `/api/ask`:
  Claude's `call_on_phone` tool queues a `call_contact` for the phone (`from` = the asking device). Its number comes only
  from the clear match of a `lookup_contact` in the same request (a saved contact's id, plus which of its numbers when
  it has several; any candidate of an ambiguous lookup, and Google "Other contacts", are refused so the assistant asks)
  or from a whole number span in the owner's request text; never a number the model typed from email, files or
  calendar (`lib/commands/call.ts`). One call per request; every attempt, refusals included, is audited as
  `device.call` / `user_finishes`. No new `Action.type`: the reply says it is waiting on the
  phone. Other `user_finishes` hand-offs go through `handoffCapability` (`lib/connectors/handoff.ts`) with the caller rules in `docs/CONNECTORS.md` §4.4; the `/api/ask` tool `open_on_phone` uses it to queue an `open_url` for a meeting join link created in the same request (one per request, same command shape, no new `Action.type`).
- Commands expire after 15 minutes; at most 20 pending per device. Delivery is polling (`GET /api/commands`), plus a
  best-effort FCM nudge to the target device's own push token right after a command is queued (`POST /api/commands`, `call_on_phone`, `start_reachy` or `handoffCapability`) (high priority,
  data-only `{ kind: "command", commandId }`, 3 s timeout, never fails the request; devices without a token, e.g.
  Reachy, just poll). The nudge carries no label, number or URL: the command is read only from `GET /api/commands`.
  The phone polls at once if visible, otherwise posts one generic "Hand-off waiting" notification (no content, no
  action except opening the app). A nudge is never an alert: not in the alert log, not relayed to the watch, no
  medallion haptic.

## Safety rules baked in (from the EA operating system)
- Nothing is ever sent automatically. The brain creates drafts; sending requires `/api/drafts/:id/approve`,
  which every device surfaces as an explicit confirm (watch: tap Approve; glasses, medallion and Reachy Mini: the
  exact phrase "send it" within 30 s of hearing the draft read back; anything else, silence or a timeout cancels).
  Voice read-backs come from `GET /api/drafts`: `readback`, then "Message begins:" and the body's first sentence. The
  30 s window opens only after the read-back has played to the end, speech that started before it can't confirm,
  and the device re-fetches the draft right before approve and refuses if it is gone or changed.
- Inferred dates and facts carry `dueInferred` / `confidence` and are spoken as "inferred".
- Client data is never mixed across clients in replies.

## Medallion BLE protocol (GATT)
Service `5a1d0001-5e1d-4b1a-9e1d-51de4b1a0001`
- `…0002` AUDIO (notify): 16 kHz mono PCM16, chunks of up to 240 bytes, first byte = sequence counter (uint8)
- `…0003` CONTROL (write/notify): 0x01 start-of-utterance, 0x02 end-of-utterance, 0x03 cancel,
  0x10 phone→medallion "thinking" (pulse LED), 0x11 "reply delivered" (short haptic), 0x12 "needs attention" (double haptic)
- `…0004` BATTERY (read/notify): uint8 percent
Phone reassembles audio → WAV → `/api/transcribe` → `/api/ask` (device: "medallion") → speaks reply on glasses/earbuds,
shows it on watch. The medallion itself has no speaker.

## Reachy Mini (desktop robot)
A Reachy Mini app (`/reachy`, Python, runs under the Reachy Mini daemon). It talks to the brain directly over HTTPS
with its own device token (device kind `"reachy"`): mic → endpointing → 16 kHz WAV → `/api/transcribe` → `/api/ask`
→ `/api/speak` → robot speaker. It polls `/api/alerts` about every 60 s instead of FCM. Activation is tap-to-talk
from its settings page (port 8042); an on-device wake word is optional and off by default, so room audio is not
streamed to the cloud. Draft approval uses the same "send it" rule and still goes only through `/api/drafts/:id/approve`.
The brain can't reach the home LAN, so the **phone** starts Reachy: on the owner's tap (Reachy card: Chat / Brief /
Dance) it calls the robot's daemon over plain HTTP at a `.local` mDNS name (default `reachy-mini.local:8000`):
`GET /api/apps/current-app-status`, then `POST /api/apps/start-app/sidekiqq_reachy/no-evict` (plain `start-app` only
if that route is 404). It never stops or evicts another app or remote session, sends the daemon no token or owner
data, and doesn't follow redirects. Once the app reports `running`, the phone queues `reachy_wake` with
`POST /api/commands` (`target.device: "reachy"`); that tap is the hand-off's "user finishes" step.
**Find Reachy** (phone only, no brain call): legacy-unicast mDNS questions for `_reachy-mini._tcp.local` (PTR, then SRV
if missing) from an ephemeral UDP port, about 3 s. Results are SRV target `.local` names + ports that pass the same
host rule as a typed address (never an IP) and are saved only when the owner taps one.

`reachy_wake` on Reachy: the robot has no screen, so the owner's tap is the one on the device that created the command
(only paired owner devices can). Reachy polls `GET /api/commands` every 30 s (or the alert interval if shorter, same
backoff) and runs a wake only while the latest successful GET lists it: `chat` = greeting + one Talk-style listen,
`brief` = daily brief, `dance` = motion only, `game` = not built yet (spoken "coming soon", acked `failed`); an unknown
`activity` does nothing and is acked `failed`. A wake never interrupts a turn, listening, speech or a pending "send it":
it waits for an idle robot, and is acked `dismissed` without acting if it waited more than 2 minutes (a `chat`, which
opens the mic, also if its `at` is more than 2 minutes + 60 s clock skew old). Handled ids are
claimed and persisted before acting, so re-delivery, lost acks or a restart never repeat one (lost acks are re-sent
while the command is still listed). Kinds Reachy doesn't run are ignored and not acked.

## Connectors
Connecting more services (Outlook, IMAP, Zoom, Meet, Kroger, remote MCP servers) follows `docs/CONNECTORS.md` (framework
slices 1–4 implemented: every Gmail/Calendar/Drive/Contacts call goes through `invokeCapability` and its fixed policy table;
`email.draft` creates the pending Draft with its code-built `readback`; the owner manages connections on the dashboard Connections
screen; a refresh failure marks the connection `needs_reauth` and raises one `connection_needs_reauth` alert; Outlook / Microsoft 365
is a read-only `email.read` connector when `MICROSOFT_CLIENT_ID`/`MICROSOFT_CLIENT_SECRET` are set, and when Gmail and Outlook are both
connected and usable only Gmail is read; drafts are Gmail only so far): capability interfaces, a fixed per-capability safety policy, and confirm-tier actions stored as Drafts so
`/api/drafts/:id/approve` stays the only executor.

## Auth
Single-owner system. Brain issues long-lived device tokens via a one-time pairing code shown on the phone
(`/api/devices/pair`). Google OAuth tokens live server-side only (encrypted in Redis).
