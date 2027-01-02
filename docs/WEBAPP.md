# SideKiqq Customer Web App — Design

Status: design only (2026-11-12). Nothing here is built yet. It turns the owner dashboard in
`brain/src/app/(dashboard)` into an installable web app (PWA) for customers and plans multi-tenant
accounts. Native apps stay for what a browser can't do (§9).

The rules that do not change:

- Nothing is sent except through `POST /api/drafts/:id/approve`, after an explicit confirm. On the
  web that confirm is a tap on **Send** in a sheet that shows the draft's `readback` first.
- No push notification, link, voice phrase or command can approve a draft by itself.
- One customer's data is never readable with another customer's credentials (§3.7 has the tests).

Each section ends with the backlog slice it feeds.

---

## 1. Scope: what the web app is

The web app is the existing dashboard, made installable and mobile-first, plus voice. It is
served by the brain (same Next.js app, same origin), so it needs no new CORS rules or API hosts.

| Screen | Web app | Notes |
|---|---|---|
| Sign in | yes | Single-owner secret until accounts land (§3); then "Sign in with Google" |
| Today (brief + Top 5) | yes | Existing `/dashboard` page |
| Follow-ups | yes | Existing; "Draft a reply" creates a Draft as today |
| Commitments | yes | Existing; mark done |
| Drafts + confirm-to-send | yes | Existing `/dashboard/drafts/[id]` confirm; tap Send |
| Talk (tap-to-talk) | yes, foreground only | §6 |
| Alerts | yes | Web Push (§5) + the alert log when the app is open |
| Hand-offs (call, join link) | yes, tap to open | §7 |
| Connections | yes | Existing Connections screen |
| Devices | yes | Pair native devices with a code; revoke (API done; button in the backlog) |
| Account | yes | Name and time zone (done, owner); sign out everywhere (done, owner); delete account (§3.6) after accounts |
| Medallion, watch, glasses, car, Reachy start | no | Native (§9) |

URLs stay where they are for now (`/login`, `/dashboard/*`) so slice 1 moves no routes. The
manifest uses `start_url: "/dashboard"`, `scope: "/"`, `display: "standalone"`, and the colours
from `/design/tokens.json`. `/design` has no app icons yet; slice 1 renders them (192, 512,
512 maskable, 180 apple-touch) from `site/public/favicon.svg` with a generator script whose output
is checked in, and adds them to `design/README.md`.

### 1.1 Service worker: offline shell only

Dashboard pages are server-rendered **with the customer's data in the HTML**. Caching a page would
cache drafts, names and email excerpts on the device. So the service worker (`/sw.js`, scope `/`):

- precaches one static `/offline` page ("You're offline. SideKiqq needs a connection."), the icons
  and the manifest;
- caches `/_next/static/*` (content-hashed, no user data) cache-first;
- calls `respondWith` only for (a) navigations to `/dashboard*` and `/login`, served network-only
  with `/offline` as the fallback on a network error, and (b) `/_next/static/*`. Every other
  request passes straight through untouched: `/api/*`, `/auth/*` and OAuth callbacks (no offline
  fallback there either), RSC fetches (`?_rsc=`) and server-action POSTs, which carry personal
  data. No caching, no background sync, no queued approvals;
- never caches a response with `Set-Cookie`, a non-200 status or `Cache-Control: no-store`.

Dashboard pages already get `Cache-Control: private, no-store`, `X-Frame-Options: DENY` and
`Referrer-Policy: same-origin` from `dashboardGuard`; API routes that carry data must send
`no-store` too, so the HTTP cache doesn't keep them either.
Sign-out deletes nothing from the service worker cache because nothing personal is in it; a test
asserts the cache allowlist is only `/offline`, icons, manifest and `/_next/static/`.

**Feeds:** web app slice 1.

---

## 2. Today vs. after accounts

All four web slices can ship with today's single-owner sign-in, but slices 2–4 need the browser
to call device routes (`/api/transcribe`, `/api/ask`, `/api/speak`, `/api/commands`,
`/api/alerts`, `/api/devices/register`). Today those are `withDevice`, the edge middleware 401s
any `/api/*` call without a bearer header, and the browser never holds a device token (the
dashboard's token stays server-side, today in `lib/dashboard/web-device.ts`). So slice 2 starts with
the owner-only version of §4.2: `withPrincipal` (session or device token), the middleware
allowance for the session cookie on those routes, and one `web` device record per signed-in
browser. Accounts (§3) then only change how the tenant is found. Accounts come before any customer
other than the owner signs in.

---

## 3. Multi-tenant accounts

### 3.1 Tenants and keys

- A **tenant** is one customer account. `tenantId` = `t_` + 26 random base32 chars (130 bits).
  It is never derived from an email address or Google id, and never shown to other customers.
- Every key that holds customer data lives under the tenant's **prefix**. A new tenant's prefix is
  `${REDIS_PREFIX}:t:<tenantId>` (e.g. `sk:t:t_8h2…`). All current keys (`sk:drafts`,
  `sk:conn:google:tokens`, `sk:devtok:<hash>`, …) become `sk:t:<tenantId>:drafts` and so on.
- The brain already builds every repo and the `ConnectionStore` from one `prefix`
  (`lib/deps.ts` → `createRepos(kv, { prefix })`). Tenancy is therefore "build deps from the
  tenant's prefix" rather than editing every repo. `Deps` splits into:
  - `PlatformDeps` (shared, no customer data): `kv`, `clock`, `llm()`, `push()`, `transcriber()`,
    `tts()`;
  - `TenantDeps` (per request): `tenant`, `repos`, `connections`, `googleTokens`, `connectors()`,
    `zoomAuth()`, `senders()`, built by `tenantDeps(platform, tenant)`.
  Routes get `TenantDeps` only from a resolved principal (§4). The module-level `getDeps()`
  singleton goes away for tenant data; a tenant object is never cached across requests.
- **Platform keys** (no tenant in the key, because they are how a tenant is found) live under
  `${REDIS_PREFIX}:g:` and are the only global keys allowed:

| Key | Value | Why it is global |
|---|---|---|
| `g:tenant:<tenantId>` | `{ id, prefix, createdAt, status, role, plan, dek }` | Tenant record (`dek` wrapped, §3.5) |
| `g:owner` | owner `tenantId` (SET NX, once) | Finds the owner tenant (`OWNER_SECRET`, legacy device tokens) |
| `g:ident:google:<sha256(sub)>` | `{ tenantId, at }` | Sign-in lookup (Google `sub`, never email: emails change); the tenant's own copy is `<prefix>:settings:signin:google` |
| `g:signin:<sha256(state)>` | sign-in state | Google sign-in: single use, 10 min, bound to the browser |
| `g:ident:gmail:<sha256(sub)>` | `tenantId` | One connected Google mailbox per tenant (§3.4) |
| `g:ident:microsoft:<sha256(id)>` | `tenantId` | One connected Microsoft (Outlook) mailbox per tenant (Graph `/me` `id`, §3.4) |
| `g:devtok:<sha256(token)>` | `{ tenantId, deviceId }` | Device-token lookup (replaces the per-prefix `devtok`) |
| `g:sess:<sha256(sessionId)>` | `{ v, role, tenantId, createdAt, idleExpiresAt, absoluteExpiresAt }`, TTL = idle expiry | Web sessions (§4.1); the browser's `web` device is found through the per-tenant session-device map |
| `g:sess:revoked:<sha256(sessionId)>` | `"1"`, TTL > 90 days | A revoked session stays refused even if a racing slide rewrites its record (§4.1) |
| `g:sess:index:<role>` | hash `sha256(sessionId)` → `absoluteExpiresAt` | "Sign out everywhere" finds every session to revoke (`owner` only until Google sign-in adds a per-tenant scope) |
| `g:sess:cutoff:<role>` | ISO time, TTL > 90 days, never moves back | Sessions created at or before it are refused ("Sign out everywhere"), indexed or not |
| `g:pair:<sha256(code)>` | `{ tenantId, label }`, TTL | Pairing code → tenant |
| `g:invite:<sha256(code)>` | `{ createdAt, expiresAt, note }`, TTL, single use | Invite-only sign-up (§3.3) |
| `g:oauth:<sha256(state)>` / `g:ticket:<sha256(ticket)>` | `{ tenantId, connectorId }`, TTL, single use | Unauthenticated OAuth legs (§3.4) |
| `g:push:<sha256(endpoint)>` / `g:fcm:<sha256(token)>` | `{ tenantId, deviceId }` | One push target belongs to one device in one tenant (§5) |
| `g:tenants` | hash of tenantId → `{ prefix, googleConnected }` | Cron fan-out (§3.8) |
| `g:connreq` | hash of request id → request text + `sha256(tenantId)` + `fromOwner` | Platform connector-request queue (§3.3) |
| `g:rl:*` | counters | Per-IP limits (login, pairing, Google sign-in starts) |

  The tenant record lists its own prefix, so a tenant can be moved by changing one field.
  (`g:` and `t:` here are short for `${REDIS_PREFIX}:g:` and `${REDIS_PREFIX}:t:`.)
- Code that builds keys from `config.redisPrefix()` outside `lib/deps.ts` is moved in A1:
  `lib/dashboard/device-bridge.ts` (`dashboard:device-token`) goes away with the bridge (§4.2;
  done in 2c-ii-b-ii: the key now lives in `lib/dashboard/web-device.ts` under the tenant prefix),
  `lib/dashboard/owner.ts` (`dashlogin`) becomes `g:rl:login`, and the scan lock in
  `app/api/cron/scan/route.ts` becomes per tenant (§3.8).
- **Per-tenant profile:** the owner's name and time zone are env-wide today
  (`config.ownerName()`, `config.ownerTimezone()`) and `prompts/operating-system.md` names the
  owner. They move to a tenant profile (`name`, `timezone`, set at sign-up, editable on Account);
  the prompt gets a placeholder filled from the profile, and the env values become the owner
  tenant's defaults.

### 3.2 The owner's existing data (zero-copy, then optional move)

The owner's data already sits under `sk:*`. Migration step 1 creates the owner tenant record with
`prefix: "sk"` (the legacy prefix) and links the owner's Google `sub` to it. Nothing is copied
and the owner's devices keep working: on a `g:devtok` miss, auth falls back to the legacy
`sk:devtok:<hash>` lookup **for the owner tenant only**, and writes the `g:devtok` entry so the
fallback is used once per device.

Rules that keep the legacy prefix safe:

- New tenant prefixes are always `sk:t:<id>`. The legacy names `t` and `g` must never be used as
  repo or key names under `sk:`; a test scans the repo key builders for that.
- Account deletion (§3.6) refuses any prefix that is not exactly `${REDIS_PREFIX}:t:<tenantId>`. Deleting by
  `SCAN sk:*` would wipe every customer, so the owner tenant must be moved first.
- Before that move: the ended-session check on pages and owner routes (`sessionNotEnded(getDeps, …)`) reads the legacy
  prefix, while device revoke writes under the owner tenant's. Same prefix today; resolve the owner tenant there first.
- Optional step 2 (a script, not a route): copy `sk:<name>` keys for the known names into
  `sk:t:<ownerTenantId>:<name>`, verify counts and hashes, flip the tenant record's `prefix`,
  keep the old keys 7 days, then delete them. Dry-run by default.

### 3.3 Sign-up and sign-in with Google

- **Identity is a separate, small OAuth client flow** from the Gmail connector: scopes `openid
  email profile` only, PKCE, `state` and `nonce`. Signing in never grants Gmail/Calendar access;
  connecting Google on the Connections screen still asks for those scopes with its own consent.
  (Same Google Cloud project is fine. Restricted Gmail scopes still need verification past 100
  test users: the existing `[needs-human]` item.)
- Routes: a server action on the login page (or the Account screen, to link) → Google → `GET /auth/google/callback` (built in Google sign-in slice 1; see §10). The callback verifies
  the ID token (issuer, audience, expiry, nonce, `email_verified`), looks up `g:ident:google:…`,
  and either signs in or creates a tenant.
- **Sign-up is invite-only at first** (`SIGNUP_MODE=invite|open`, default `invite`): a new identity
  needs a single-use invite code minted by the owner. This keeps the account count under the
  Google test-user limit until verification is done.
- A new customer's profile starts from Google's `given_name` (else `name`) and the browser's time zone, each only
  when `lib/profile.ts` accepts it (done in A3, profile at sign-up).
- The owner tenant is marked `role: "owner"`. Only it may use `OWNER_SECRET` routes (ops
  endpoints). `OWNER_SECRET` maps to the owner tenant and never to any other.
- `POST /api/devices/pair-code` takes the owner secret or a session (done in A3, session-auth
  pair-code: fail-closed same-origin, never a device token), and the code joins the credential's own
  tenant, so each customer pairs devices from their own Devices screen once sessions name customers.
- Connector requests become a platform queue (`g:connreq`), each row with `sha256(tenantId)` and
  the request text only, so the owner/crew sees every customer's requests without reading their
  data. Customers see their own requests only.
- **Unverified:** Google sign-in from inside an iOS Home Screen app (the OAuth page is outside the
  app's scope, and Google blocks embedded webviews). Test on a device in A3. Fallback: the app
  opens a same-origin start page that begins the flow, and the callback lands back in scope.

### 3.4 Per-tenant connections

- `ConnectionStore` is built per tenant from its prefix, so tokens live at
  `sk:t:<id>:conn:<connectorId>:tokens`.
- AAD becomes `sidekiqq:conn:<tenantId>:<connectorId>:v2`, so a ciphertext copied into another
  tenant's key fails to decrypt. The owner tenant keeps reading `v1` AAD until its data is moved.
- The connect ticket and OAuth `state` are created by an authenticated tenant but redeemed on
  unauthenticated browser legs. Each is written as `g:ticket:<t>` / `g:oauth:<state>` → tenantId
  plus `connectorId` (single use, GETDEL, same TTLs as today), and the PKCE verifier stays under
  the tenant prefix. The callback takes the tenant only from that record, never from a query
  parameter, and rejects a record whose `connectorId` differs from the route's. The legacy public
  `/api/google/connect` alias was deleted in A2-iii; `/api/google/callback` stays until the owner
  moves Google's registered redirect URI to `/api/connections/google/callback`.
- On callback, the connected provider account is shown on the Connections screen. One Google
  account may be connected to only one tenant (`g:ident:gmail:<sha256(sub)>`), so a customer
  can't attach someone else's mailbox via a shared sign-in. The same holds for Microsoft
  (`g:ident:microsoft:<sha256(id)>`, Graph `/me` user `id`; A3-iii).

### 3.5 Encryption and keys

- Each tenant gets a random 256-bit data key (DEK), stored in its tenant record wrapped
  (AES-256-GCM) by `TOKEN_ENCRYPTION_KEY` (AAD `sidekiqq:dek:<tenantId>`). Connection tokens,
  the dashboard/web device tokens and Web Push subscriptions are encrypted with the tenant DEK.
- Key rotation of `TOKEN_ENCRYPTION_KEY` re-wraps DEKs only (the existing `_PREV` key ring).

### 3.6 Account deletion

`POST /api/account/delete` (session only, re-confirm by typing "delete", then a fresh Google
sign-in within 5 minutes):

1. Mark the tenant `status: "deleting"`; every principal for it is refused from now on.
2. Revoke each connection at the provider (best effort, as disconnect does today).
3. Delete the DEK from the tenant record (crypto-shred: anything missed is unreadable).
4. Delete global index entries: `g:devtok` for each device, `g:sess` (and the tenant's session index/cutoff), `g:ident:*` (read the
   connection's `accountId` before step 3, or let the takeover rule of A3-ii reclaim
   `g:ident:gmail:`/`g:ident:microsoft:` entries of a `deleting`/missing tenant), `g:push`,
   `g:fcm`. Live `g:pair` codes have no tenant → codes index and are left to expire: the pair
   route refuses a code whose tenant is missing or not `active`.
5. `SCAN MATCH ${REDIS_PREFIX}:t:<id>:*` and delete in batches (the `KV` interface gains `scanKeys`), then the
   tenant record, then the `g:tenants` entry.
6. A deletion log line with tenantId hash and timestamp only.

It is idempotent and resumable; a cron step finishes any tenant stuck in `deleting`.

### 3.7 Proving no cross-tenant reads

- **Principal-only tenancy:** the tenant is taken only from a credential (session, device token,
  pair code, OAuth state/ticket). No route reads a tenant id from a header, body or query.
- **Static test:** `config.redisPrefix()` may be used only by the platform key module and
  `tenantDeps`; any other use fails the test (like `no-send.test.ts`).
- **Access-log test:** the fake KV records every key touched. A suite creates tenants A and B
  with data, calls every route with A's device token and A's session, and asserts each touched key
  starts with A's prefix or is a listed `g:` key with A's id in its value. For a legacy-prefix
  tenant (the owner, prefix `sk`), the key must also not start with `sk:t:` or `sk:g:`. The suite
  runs twice: A = a normal tenant, and A = the owner tenant. The route list is read from the
  filesystem, so a new route without a case fails.
- **Swap tests:** B's draft id with A's token → 404 (not 403, to avoid confirming existence);
  B's connect ticket in A's session; a v2 ciphertext copied from B to A fails to decrypt.
- Claude context: conversations, timeline and clients are tenant repos, so a prompt is built only
  from one tenant's data. Logs carry `sha256(tenantId)` prefixes, never content.

### 3.8 Cron, limits and caps

- **Scan fan-out:** `/api/cron/scan` takes tenants from `g:tenants` with Google connected, oldest
  scan first, and scans as many as fit in a 240 s budget, with a per-tenant lock
  `sk:t:<id>:lock:scan`. Each tenant still gets its own cursor and backlog handling (QA H1). At
  more than a few dozen tenants, this needs Vercel Pro's frequent cron or a queue (QStash): an
  owner decision.
- **Per-tenant limits** (env-configurable, 429 `tenant_limit` with `retryAfter`):
  `/api/ask` 20/min and a daily Claude token budget; `/api/transcribe` 30 min audio/day;
  `/api/speak` 20 000 chars/day; 10 paired devices; 5 browsers with push; 200 pending drafts.
- **Platform caps:** a global daily spend ceiling for Claude/OpenAI that turns off voice and
  briefs for everyone (with a clear message) instead of overspending.
- **Pairing codes** stay 6 digits for existing device apps, are written `NX` so two tenants never
  share a live code (since A2-ii the issuer also skips digits live as a legacy owner code; the
  check-then-write leaves a tiny race, accepted), and keep the per-IP limit (`g:rl:pair`). A global failed-attempt count only raises an
  owner alert (it never blocks pairing, so one attacker can't lock out every tenant). Once there
  are many tenants, move to 8 digits (device apps should accept 6–8 now).

**Feeds:** "Brain: multi-tenant accounts" (slices A1–A8 in §10).

---

## 4. Web sessions vs. device tokens

| | Web session | Device token |
|---|---|---|
| Who | A browser (installed PWA or tab) | Phone, watch, glasses, medallion via phone, Reachy, iPhone |
| How issued | Google sign-in (owner secret until accounts) | One-time pairing code from the web app's Devices screen |
| Carried as | `__Host-skq_session` cookie (renamed from `skq_session` in A3): HttpOnly, Secure, SameSite=Strict, Path=/ | `Authorization: Bearer` |
| Lifetime | 30 days, sliding on use, never more than 90 days from sign-in (A3; was 7 days fixed) | Until revoked |
| Revocation | Delete `g:sess` record and that browser's `web` device (with its push subscription; the client also calls `pushSubscription.unsubscribe()`); "Sign out everywhere" and session expiry do the same for each | `POST /api/devices/:id/revoke` (owner secret; for a `web` device it ends that browser's session too) |
| CSRF | `Origin` / `Sec-Fetch-Site` must be same-origin on every non-GET; on session-authenticated device routes it fails closed (both headers missing = refused; today `requireOwnerOrSession` lets that through) | Not cookie-based |

### 4.1 Session format

The v1 cookie was stateless (`v1.<exp>.<nonce>.<sig>`) and couldn't be revoked one at a time. `v2`
(shipped in A3, see the status note in §10) is `v2.<sessionId>.<sig>` with the record in `g:sess:<sha256(sessionId)>`. Signing (HMAC with
`SESSION_SECRET`) stays as a cheap edge pre-check; the Node route checks the record. This closes
"Dashboard: server-side session revocation". The rename and format change touch `middleware.ts`
(including its connections-cookie bypass), `lib/dashboard/guard.ts` and `lib/dashboard/owner.ts`.
Existing v1 cookies are refused once A3 ships, so the owner signs in once more.

Google's callback is a cross-site navigation, so a `SameSite=Strict` cookie set on its 302
redirect may not be sent on the next request. The callback sets the cookie and returns a tiny
same-origin page that moves on to `/dashboard` with a `<meta http-equiv="refresh">` and a plain
link (no inline script, so it passes the CSP in §8).

iOS keeps a Home Screen web app's cookies and storage separate from Safari. A customer who signed
in in Safari must sign in again inside the installed app; the install screen says so.

### 4.2 One principal, one approve path

Today the dashboard calls device routes in-process as a hidden paired device ("Owner web
dashboard", kind `phone`). With a `web` device kind (§6.3):

- each signed-in browser gets its own device record (`web`, named like "Chrome on Android"),
  linked from its session. Its push subscription, its hand-offs and its revoke belong to that
  browser, and the timeline says "approved on web";
- device routes move from `withDevice` to `withPrincipal`, which accepts a device token **or** a
  session (plus the fail-closed CSRF check) and yields the same `{ tenant, device }`. The approve
  route stays the single executor;
- **the confirm check moves into the approve route for sessions.** It used to live only in the
  bridge (`approveDraftFromDashboard`, removed in 2c-ii-b), which required `confirm="send"` and
  a fingerprint of what the dialog showed (`draftFingerprint`), recomputed on the server. With a
  session principal, `POST /api/drafts/:id/approve` requires `{ "confirmation": <fingerprint> }`
  in the body, computed by the same `draftFingerprint`, and returns 409 `changed` (nothing sent)
  on a mismatch. Device-token callers keep today's body (their confirm is on the device). The
  bridge stays until this exists and is tested; then it is removed;
- the hidden "Owner web dashboard" device (kind `phone`, touched on every dashboard action) is
  migrated to kind `web` in slice 2, so `resolveTarget` no longer sends phone hand-offs to a
  device that never polls. Until then it is excluded from targeting;
- `/api/connections*` and other owner routes keep refusing device tokens.

**Status (2026-11-16, slice 2c-i, `crew/web-principal`):** `withPrincipal` + `authenticatePrincipal` +
fail-closed `requireSameOrigin` (lib/auth.ts; an explicitly set `APP_URL` origin is accepted too, for
proxies); `GET /api/drafts`, approve and discard use it and the middleware lets the session cookie reach only
those three paths; approve requires `{ "confirmation" }` = `draftFingerprint` (moved to `lib/confirmation.ts`)
of the draft re-read under the send lock (400 `confirmation_required`, 409 `changed`). The session maps to the
single shared "Owner web dashboard" `web` device (the `phone` → `web` migration already shipped in 2a). Still to
do (2c-ii): one `web` device per browser (with v2 sessions or a session-nonce map; also fixes the first-use
race that can mint two shared devices), move `/api/ask`, `/api/transcribe`, `/api/speak` and commitments to
`withPrincipal`, have the dashboard post to approve as a session, then remove the bridge.

**Status (2026-11-17, slice 2c-ii-a, `crew/web-principal-routes`):** `/api/ask`, `/api/transcribe`, `/api/speak`,
`GET /api/commitments` and `POST /api/commitments/:id/complete` are on `withPrincipal`, and middleware's
`PRINCIPAL_ROUTES` lets the session cookie reach exactly those paths (plus the drafts routes). Session writes get the
same fail-closed same-origin check; a session asks only as `web`. The dashboard still uses the in-process bridge for
now. Remaining (2c-ii-b and later): the Talk screen posts to these routes from the browser (lifting the 30 s
server-action cap), the Drafts dialog posts `{ confirmation }` to approve as a session, commitments complete from the
browser, then remove `device-bridge.ts`; one `web` device per browser after that.

**Status (2026-11-19, slice 2c-ii-b-i, `crew/web-session-drafts`):** the Drafts confirm dialog, Discard and
Commitments "Mark complete" post from the browser as the session (`lib/dashboard/browser-api.ts`): approve sends
exactly `{ "confirmation": draftFingerprint }` (computed by the server page from what the dialog shows), only from the
dialog's own button, same-origin with `credentials: "same-origin"`; ids and fingerprints are shape-checked before any
request. A network error or a 502/504 on approve says the result is unknown (check before retrying); a 401 sends the
owner to `/login?next=…`; an approve `warning` shows as a fixed notice on Drafts (`done=sent_warning`, the text is not
put in the URL). `lib/dashboard/approval.ts` and the approve/discard/complete server actions are gone, so the bridge
no longer touches drafts or commitments. Remaining: the Talk screen posts to `/api/transcribe`, `/api/ask` and
`/api/speak` from the browser (lifts the 30 s cap), then remove `device-bridge.ts`; one `web` device per browser.

**Status (2026-11-28, slice 2c-ii-b-ii, `crew/web-talk-direct`):** the Talk screen posts to `/api/transcribe` (the
16 kHz WAV as `audio/wav`), `/api/ask` (`device: "web"`) and `/api/speak` from the browser as the session
(`lib/talk/client.ts`: same-origin, `credentials: "same-origin"`, `no-store`, `redirect: "error"`; it can post to
those three paths only, a static test checks it). The client cap is now 60 s (§6.1). A 401 sends the owner to
`/login?next=/dashboard/talk`. The Talk server actions and `lib/dashboard/talk.ts` are gone, and the in-process
bridge is removed: `device-bridge.ts` is now `lib/dashboard/web-device.ts`, which only mints and finds the shared
`web` device (one lookup, `{ token, device }`), with its token key under the tenant prefix, so the static
`REDIS_PREFIX` test has no exceptions left. Remaining: one `web` device per browser (v2 sessions or a session-nonce
map; also fixes the first-use race that can mint two shared devices).

**Status (2026-11-29, slice 2c-iii, `crew/web-browser-devices`):** one `web` device per signed-in browser, with a
session-nonce map until v2 sessions (A3). `readSession` (lib/dashboard/session.ts) returns the v1 cookie's signed nonce
and expiry; `lib/dashboard/web-device.ts` keeps `<prefix>:dashboard:session-device:<sha256("web-session:" + nonce)>` →
the device id and token, AES-256-GCM sealed with `TOKEN_ENCRYPTION_KEY` (AAD bound to the nonce hash), expiring with the
session. First use mints a `web` device named from the User-Agent ("Chrome on Android", "Safari on iPhone"; never the
raw header) and claims the entry with SET NX; a concurrent loser revokes its own device, so one browser never holds
two. Sign-out (`logout` → `endWebSession`) revokes that browser's device, clears its Web Push subscription and marks
the nonce ended (`…:dashboard:session-ended:<hash>`, until the cookie would expire). An ended cookie is 401 on every
`withPrincipal` route (instead of minting a new device), on `/api/connections*` (`requireOwnerOrSession`) and in every
dashboard page and server action (`requireOwnerSession`, or `currentDashboardPrincipal` on the screens built for customers too; both fail closed if the store errors). Since 3b-ii-b-iii,
`POST /api/devices/:id/revoke` ends the session the same way. A sign-out that lands while a first request is minting
revokes the new device too. Each mint sweeps devices whose session expired (index hash `…:dashboard:web-sessions`) and,
once (while the old stored token still exists), retires the old shared "Owner web dashboard" device (kind `web` or
legacy `phone`), so a device paired later under that name is never touched. Hand-offs to `web` go to the browser seen
most recently (`resolveTarget`). The Devices screen tags "this browser". Limits until A3: the edge middleware only
checks the signature, so a copied signed-out cookie still reaches the page shell before the Node check redirects it,
and "sign out everywhere" arrived with A3 (Account screen, see §10).

**Feeds:** web app slice 2 (device kind), accounts A3 (sessions).

---

## 5. Web Push next to FCM

- Keys: `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` (`mailto:` or the site URL).
  Sending uses the `web-push` npm package in the Node runtime (RFC 8291 encryption).
- **Subscribe** (only on a user tap of "Turn on alerts", never on page load): service worker
  `pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })`, then
  `POST /api/devices/register` with `{ "transport": "webpush", "subscription": { endpoint, keys:
  { p256dh, auth } } }`. `transport` defaults to `"fcm"` (current body unchanged);
  `RegisterDeviceSchema`'s `fcmToken` becomes required only when `transport` is `"fcm"`. The APNs
  item adds `"apns"` the same way. Contract change: ARCHITECTURE.md, TS, Kotlin, Swift models.
- **Endpoint allowlist:** the brain POSTs to the endpoint, so it must be `https` on a known push
  service host (`fcm.googleapis.com`, `updates.push.services.mozilla.com`, `*.push.apple.com`,
  `*.notify.windows.com`), with no credentials or port. Others get 400. This blocks SSRF.
- **Storage:** on the browser's `web` device record, encrypted with the tenant DEK. The global
  `g:push:<sha256(endpoint)>` index (and `g:fcm:<sha256(token)>` for FCM, replacing today's
  per-prefix de-dup in `setFcmToken`; since A2-iv both run, the per-prefix one for rollback) maps each target to one device in one tenant. On register,
  the endpoint or token is cleared from any other device in any tenant, so a browser or phone
  reused by another account never gets the previous account's alerts.
- **Delivery:** `deliverAlert` (`lib/push/alerts.ts`) already writes the alert log and calls FCM;
  it also sends Web Push to the tenant's `web` devices. The payload is the alert's
  `title`, `body`, `kind`, `importance` and ids, the same as the FCM data, and nothing more (no
  draft bodies). TTL 24 h; `Urgency: high` for CRITICAL, `normal` otherwise.
- **Errors:** 404/410 clear that subscription. 400/413 and 5xx do not (as with QA H3: a payload
  problem must not drop subscriptions). 429 backs off.
- **No silent pushes.** Every web push must show a notification (iOS revokes subscriptions that
  don't), so the command nudge is not sent to `web` devices; they read hand-offs while open.
- **Service worker:** `push` shows the notification built from the payload; `notificationclick`
  focuses or opens `/dashboard` (or the related screen), chosen from a fixed list of same-origin
  paths by `kind`, never from a URL in the payload. No notification actions: nothing can be
  approved or sent from a notification.
- **Lock-screen content:** the alert `body` can include client names and an email gist, as FCM
  does today. Account gains an "Alerts hide content" setting that sends only a generic title.
- **iOS:** Web Push works only in a Home Screen web app on iOS/iPadOS 16.4+. In a Safari tab the
  app shows "Add to Home Screen to get alerts" instead of the button. Android Chrome and desktop
  browsers work in a tab.
- **Fallback:** while the app is open it polls `GET /api/alerts` every 60 s (cursor kept in
  memory), so alerts still show where push is denied or unsupported.

**Feeds:** web app slice 3.

**Status (slice 3a, 2026-11-18, `crew/web-push`):** brain side and service worker done.
`POST /api/devices/register` takes `transport: "webpush"` from `web` devices only (FCM refused for them), with the
endpoint allowlist and key checks in the schema (`lib/push/endpoint.ts`) and again before every send. Subscriptions
live in `WebPushStore` (`lib/push/webpush-store.ts`), sealed with `TOKEN_ENCRYPTION_KEY` and bound to the device id
(A4 moves this to the tenant DEK), with a per-prefix `webpush:ep:<sha256>` index that moves an endpoint to the newest
device (A2-iv added the global `g:push:` index next to it). `deliverAlert` sends Web Push first and never lets it block FCM or
the log; 404/410 clear, 429 sets a `webpush:backoff:` key for Retry-After (60 s–1 h), 400/413/5xx keep. `web-push`
3.6.7 (pinned) sends; VAPID_* unset = off. The worker's `push`/`notificationclick` handlers follow the bullets above
(`email` → `/dashboard`, `commitment_overdue` → `/dashboard/commitments`, `connection_needs_reauth` →
`/dashboard/connections`). **Remaining (3b):** the "Turn on alerts" button (tap only) and the iOS "Add to Home
Screen" hint, handing the page the VAPID public key, registering from the dashboard session (needs one `web` device
per browser from slice 2c-ii and `/api/devices/register` on `withPrincipal`), turning alerts off (clear the
subscription; also on device revoke), a `pushsubscriptionchange` handler (re-register a rotated subscription), the
60 s `/api/alerts` fallback while open, and the "Alerts hide content" setting. Known gap: if a sealed record can't be
decrypted (key rotated without `_PREV`), its endpoint index entry lingers until that endpoint is registered again.
Not tried against a real push service yet.

**Status (slice 3b-i, 2026-11-30, `crew/web-push-toggle`):** `POST /api/devices/register` is on `withPrincipal` (the
session registers as this browser's own `web` device, so it can only send `transport: "webpush"`; same fail-closed
same-origin check) and `DELETE /api/devices/register` turns alerts off (clears the subscription and its endpoint index;
idempotent; works with VAPID unset; `web` devices only). Middleware lets the cookie reach exactly that path. The Devices
screen has an "Alerts on this browser" card (`AlertsToggle.tsx` + client-safe `lib/push/browser.ts`): the VAPID public
key comes from the server render; the permission prompt and `pushManager.subscribe` run only in the button's click
handler; an existing subscription made with the same key is reused, one made with another (or an unreported) key is replaced,
and one made by the tap is undone if the brain refuses it; with no service worker registered (e.g. `next dev`) the
card says so before any prompt; a browser that is on can always turn off, even with VAPID unset; the endpoint is checked against the same allowlist before posting. On
iPhone/iPad (including desktop-mode iPadOS) outside the Home Screen app it shows the "Add to Home Screen" hint instead.
Turning off calls the brain first, then unsubscribes locally. Web devices with a subscription get the "alerts on" tag
(only a yes/no reaches the page). Sign-out already clears the subscription (2c-iii). **Remaining (3b-ii):** the
`pushsubscriptionchange` handler, the 60 s `/api/alerts` fallback while open, "Alerts hide content", and clearing on
device revoke once `POST /api/devices/:id/revoke` exists. Not yet tried in a real browser against a real push service.

**Status (slice 3b-ii-a, 2026-12-02, `crew/alerts-fallback`):** the 60 s fallback. `GET /api/alerts` is on
`withPrincipal` (the session reads the tenant's alert log, the same one devices read; it is a GET, so like the other
session reads it relies on the SameSite=Strict cookie and no CORS rather than the write-only same-origin check), and
middleware lets the cookie reach exactly that path. `AlertsFallback` (in the dashboard layout, next to the hand-off
cards; logic in client-safe `lib/alerts/browser-api.ts`) reads it while the page is visible, every 60 s and on
focus/visibility (at most once per 5 s). The cursor lives in memory only: the first read pages through the log (up to
20 pages of 100) and keeps just the cursor, so only alerts that arrive after the page opened show; later reads follow
`more` up to 3 pages and resume from the last good page. Cards (newest first, at most 5) show the clipped title and
body, a "View" link to the same fixed path by `kind` as the service worker (a test keeps the two lists equal) and
Dismiss; nothing on them acts. The cards stay hidden only when Web Push really reaches this browser: notifications
granted, the brain holds a subscription for this browser's `web` device with VAPID on (yes/no + public key from the
layout's server render), and the browser holds a subscription made with that key. A subscription only the browser
remembers (after sign-out and back in, a 404/410 clear, VAPID off or rotated) keeps the cards showing; the cursor moves
either way. If the log goes backwards (store reset) the next read becomes a fresh baseline. 401 stops polling. Known
gaps: the server facts are read once per full load, so right after turning alerts on in a tab the cards can duplicate
the notification until a reload; if the first read fails, alerts that arrive before a first read succeeds don't become
cards (they are still in the log and on Today); the component has no rendered (jsdom) test yet, only its logic in
`lib/alerts/browser-api.ts` is tested. **Remaining (3b-ii-b):** `pushsubscriptionchange`, "Alerts hide content", and
clearing on device revoke once the revoke route exists.

**Status (slice 3b-ii-b-i, 2026-12-04, `crew/push-sub-change`):** the worker's `pushsubscriptionchange` handler. It
takes `event.newSubscription`, or subscribes again with `oldSubscription.options.applicationServerKey`, and posts
`{ transport: "webpush", subscription, replaces: <old endpoint> }` to `POST /api/devices/register` as the signed-in
session (same-origin, cookie, no redirects). The brain stores it only if this browser's `web` device still holds the old
endpoint, or holds nothing because a send got 404/410 for exactly that endpoint (`webpush:gone:<deviceId>` = its hash,
7 days; only for 404/410, not for an endpoint that fell off the allowlist; turning alerts off, sign-out and any new
registration delete it), and a replayed rotation onto the endpoint it already holds is a 200 refresh; otherwise 409 `not_subscribed` and nothing
is stored, so a rotation never turns alerts on for a session that didn't tap. The worker first uses `getSubscription()` (so a subscription the page's tap already made is posted, never
undone), and only subscribes itself when there is none. With no old subscription (the spec allows null) or no key, the
worker does nothing and the Devices screen offers "Turn on alerts" again. A subscription the worker
made itself is unsubscribed on a definite refusal (4xx other than 408/429); network errors, 5xx and 429 keep it. Known
gaps: no retry after a network failure (the brain clears the dead endpoint on its next 404/410, and the fallback cards
show); the KV has no compare-and-set, so `replace` and the send's `clearIfEndpoint` re-read the sealed record right
before writing and give way if it changed; that narrows a turn-off-vs-rotation or 410-vs-rotation race to a single
write but doesn't close it; the worker re-subscribes with the old subscription's VAPID key, so after a server key
rotation the new subscription is dead until a send clears it (sends to it fail as `failed`, which keeps it). Chrome rarely fires the event;
Firefox does. Not tried in a real browser.

**Status (slice 3b-ii-b-ii, 2026-12-06, `crew/alerts-hide-content`):** "Alerts hide content". An account-wide
setting at `<prefix>:settings:alerts` (`AlertSettingsStore`, `lib/push/alert-settings.ts`, on `TenantDeps`; absent =
content shown, as before). With it on, `deliverWebPush` sends only `{ title: "SideKiqq", body: "You have a new alert.
Open SideKiqq to see it.", kind?, importance? }`: no alert text, no client, no ids. `kind` still picks where a tap goes
and CRITICAL still stays on screen. It fails closed: if the setting can't be read or parsed at send time, content is
hidden. The Devices screen's "Alerts on this browser" card has the switch (server action
`setAlertsHideContentAction`, owner session, only `on=1|0`, outcome codes in the redirect only); when the setting can't
be read the card shows a "Keep content hidden" button instead of a switch. The alert log, the in-app alert cards and
Today keep the full text (they are behind sign-in). Known gaps: FCM to the native apps is not covered yet (the phone
builds its own notification from the data); hidden alerts carry no ids, so the worker sets no `tag` and each one stacks
as its own notification; alerts already queued at a push service (TTL 24 h) before the switch was turned on still show
their text.

**Status (slice 3b-ii-b-iii, 2026-12-10, `crew/device-revoke`):** clearing on device revoke, which finishes slice 3.
`POST /api/devices/:id/revoke` (owner secret only; `lib/devices.ts`) revokes the device, deletes its Web Push
subscription and endpoint index and, for a `web` device, ends the dashboard session behind it (`endDeviceSession` in
`lib/dashboard/web-device.ts`, using the `…:dashboard:web-sessions` index): the lost browser's cookie is refused on
pages, server actions and API routes, exactly as after sign-out. `GET /api/devices` lists live devices with an `alerts`
yes/no. `sessionEnded: false` in the reply means no
session was on record for that browser; the index entry is now written before the browser can use its device, so that
should not happen. Revocation is also kept outside the device record (`<prefix>:devices:revoked`), so a late "last seen"
or push-registration write can't undo it. Known gaps: alerts that a push service or FCM already queued before the
revoke can still show; pairing codes minted from the lost browser stay valid until they expire. The
Devices screen has no Revoke button yet (its own backlog item).

---

## 6. Browser tap-to-talk

### 6.1 Capture and upload

1. On a tap of **Talk**: create or `resume()` an `AudioContext` in the tap handler (required on
   iOS), then `getUserMedia({ audio: { channelCount: 1, echoCancellation: true,
   noiseSuppression: true, autoGainControl: true } })`.
2. An `AudioWorklet` collects mono Float32 frames at the context's real rate (usually 48 kHz;
   browsers may ignore a requested rate). The worklet low-pass filters and resamples to
   16 kHz, converts to PCM16 LE, and posts chunks to the page.
3. Tap again (or 2 s of silence by a simple energy gate, or 60 s max) stops. The page stops every
   mic track at once, so the browser's mic indicator goes off: there is no open mic between turns.
4. The page writes a 44-byte WAV header (16 kHz, mono, 16-bit) and POSTs `audio/wav` to
   `/api/transcribe` (brain limit 120 s; the client caps at 60 s).

`MediaRecorder` isn't used: it produces WebM/MP4, and the brain accepts only 16 kHz PCM16 WAV.
The WAV and resampler are pure functions with unit tests (sample count, header bytes, a 1 kHz
tone survives, an 11 kHz tone is attenuated).

### 6.2 Ask and reply

- Show the transcript, then `POST /api/ask` with `{ text, device: "web", conversationId }`.
  The route uses the principal's device kind; a body `device` that differs from it is rejected
  with 400 (today `runAsk` puts the body's value into the prompt while the tools use the
  authenticated kind).
- Show `reply`; speak `spoken` via `POST /api/speak` (24 kHz WAV) played through the same
  `AudioContext`. A "mute voice" toggle (stored locally) skips `/api/speak`.
- A `draft_created` action shows the Draft card with its `readback` and a **Send** button that
  opens the normal confirm sheet. A spoken "send it" is not accepted on the web for now; adding it
  later must follow the device rule exactly (30 s window that opens only after the read-back has
  fully played, speech that started earlier can't confirm, re-fetch the draft before approve).

### 6.2a What shipped (slice 2b, updated in 2c-ii-b-ii)

The Talk screen (`/dashboard/talk`) differs from §6.1–6.2 in these ways:

- ~~Server actions ran the routes in-process and the client cap was 30 s.~~ Since 2c-ii-b-ii the
  browser calls `/api/transcribe` → `/api/ask` → `/api/speak` itself as the session
  (`lib/talk/client.ts`) and the cap is 60 s. Since 2c-iii each signed-in browser asks as its own
  `web` device (§4.2).
- The worklet only forwards Float32 frames; the page resamples (polyphase windowed sinc) and
  encodes the WAV at stop (`lib/talk/audio.ts`). A `ScriptProcessorNode` is the fallback where
  AudioWorklet is missing.
- A `draft_created` action shows its `summary` and a **Review and send** link to the Drafts
  screen, whose confirm dialog is the only send path; there is no Send button on the Talk screen.
  A `spoken` text over `SPEAK_MAX_CHARS` is read as the whole sentences that fit.

### 6.3 Contract: `web` device kind

`DeviceKind` gains `"web"` in `DEVICE_KINDS` (TS), the Kotlin `Device` enum, Swift `DeviceKind`
and ARCHITECTURE.md, including `/api/ask`'s `device` field. Native clients must tolerate `web` in
`from` fields and timelines. This also closes "Dashboard: … consider adding a `web` device kind".

**Feeds:** web app slice 2.

---

## 7. Hand-offs as tap-to-open links

- `open_url` and `call_contact` may target a `web` device. Target default: the most recently
  seen phone (as today), else the most recently seen `web` device. `reachy_start` stays phone-only:
  an `https` page can't call the robot's `http://*.local` daemon (mixed content, no mDNS).
- The app reads `GET /api/commands` while visible (every 15 s, plus on focus) and shows each
  command as a card: `label`, then the number or host on its own line, then a link.
- Links are built in the browser from validated fields, never from `label`:
  `tel:` + the number (re-checked: digits and `+ ( ) . -` and spaces, 3–15 digits, no `* # , ;`),
  or the `url` (re-checked: `https`, no credentials or port, host on the same allowlist as the
  brain). WhatsApp: `https://wa.me/<digits>`. A failing check shows "Can't open this hand-off" and
  acks `failed`.
- Nothing opens automatically: no `window.open`, no `location` assignment, no auto-click. The
  owner taps the link; the click acks `opened`. A Dismiss button acks `dismissed`. Expired
  commands vanish when the next GET no longer lists them.
- `rel="noopener noreferrer"` and `target="_blank"` on https links; `tel:` opens the dialer, which
  still needs the owner's Call tap.

**Status (2026-11-20, slice 4, `crew/web-handoffs`):** `COMMAND_TARGETS` lets `open_url`/`call_contact` target `web`
(default: newest phone, else newest `web`); `reachy_start` stays phone-only. `GET /api/commands` and the ack are on
`withPrincipal` (middleware `PRINCIPAL_ROUTES`), `POST /api/commands` stays device-only. The allowlist and the browser
re-checks live in client-safe `lib/commands/links.ts`; `components/handoffs/HandoffCards.tsx` (in the dashboard layout,
so on every screen) polls, shows label + number/host + link, acks `opened` on the tap (keepalive), `dismissed` on
Dismiss, and `failed` once for a command that fails a check. The assistant's `call_on_phone` / `open_on_phone` notes
say "waiting in the web app" when that's where it went. Since 2c-iii each signed-in browser has its own `web` device
(§4.2), so a hand-off shows only in the browser it went to (the one seen most recently).

**Feeds:** web app slice 4.

---

## 8. Security headers for the app shell

Slice 1 adds to dashboard and app routes (on top of what `dashboardGuard` already sets): a
`Content-Security-Policy` with a per-request nonce from middleware (`default-src 'self'`;
`script-src 'self' 'nonce-<n>' 'strict-dynamic'`, which Next.js App Router needs for its inline
hydration scripts; `style-src 'self' 'unsafe-inline'` until React `style={}` attributes are audited
out; `connect-src 'self'`; `media-src 'self' blob:`; `worker-src 'self'`; `frame-ancestors 'none'`;
no third-party script), `Permissions-Policy: microphone=(self), camera=(), geolocation=()` and
`X-Content-Type-Options: nosniff`. The AudioWorklet module is a same-origin file, not a `blob:`
URL (worklets follow `script-src`). `/sw.js` is served with
`Cache-Control: no-cache` and `Service-Worker-Allowed: /`.

---

## 9. What stays native, and why

| Need | Browser limit | Native app |
|---|---|---|
| Medallion press-to-talk | Web Bluetooth is Chromium only (Android/desktop), foreground, needs a tap per connect, no background; absent on iOS | Phone app (background BLE), iPhone app (CoreBluetooth restoration) |
| Always-on / wake word | No background mic; mic stops when the page is hidden | Phone, Reachy |
| Galaxy Watch, Galaxy Glasses | Can't run web apps | Wear OS app, phone app (Projected) |
| Lock-screen / background voice | Page must be visible | Phone, iPhone |
| Alerts relayed to watch / medallion haptic | Web Push reaches only that browser | Phone app relay |
| Driving (Android Auto / CarPlay) | Not available to web apps | Native car surfaces |
| Silent command nudges | Web Push must always show a notification | FCM data messages |
| Start Reachy on the LAN | https page can't reach `http://*.local` | Phone app |

---

## 10. Build order

Web app (single owner, can start now):

1. **Slice 1:** manifest, icons, `/offline`, service worker (§1.1), `no-store` + security headers
   (§8), mobile-first layout check of Today/Follow-ups/Commitments/Drafts. Tests: cache allowlist,
   SW never handles `/api/*`, headers present.
2. **Slice 2:** owner-only `withPrincipal` + middleware allowance + one `web` device per browser
   (§2, §4.2), with the approve-route confirmation fingerprint and fail-closed CSRF; migrate the
   hidden dashboard device to `web`; `web` device kind (contract + TS + Kotlin + Swift); Talk
   screen (§6). Tests: approve via session without/with a stale fingerprint sends nothing, CSRF
   with missing headers refused, WAV and resampler, `/api/ask` accepts `web` and rejects a
   mismatched body `device`.
3. **Slice 3:** Web Push (§5). Tests: endpoint allowlist, register body, error handling per
   status, payload has no draft body.
4. **Slice 4:** hand-offs on the web (§7). Tests: link building rejects bad numbers/hosts, no
   auto-open.

Multi-tenant accounts (before any second customer):

- **A1** `PlatformDeps`/`TenantDeps` split; owner tenant record with `prefix: "sk"`; static
  prefix test. No behaviour change.
  **Done 2026-11-21 (`crew/tenant-deps`):** `lib/platform/keys.ts` is the only reader of
  `REDIS_PREFIX` (`globalKey`, `tenantPrefixFor`, `legacyOwnerPrefix`, reserved `t`/`g`);
  `lib/platform/tenants.ts` `TenantRegistry` (`g:owner`, `g:tenant:<id>`, `g:tenants`; records
  whose prefix doesn't fit their id/role, or that claim the owner role or legacy prefix without
  being the `g:owner` tenant, are refused; prefixes are stored absolute, so changing
  `REDIS_PREFIX` makes the old owner record unreadable on purpose; `createCustomerTenant` exists but no route
  calls it); `lib/deps.ts` now has `PlatformDeps`, `TenantDeps` (with `tenant: { id, prefix }`),
  `tenantDeps(platform, scope)` and `buildDeps` = platform + legacy owner scope (same keys).
  Owner sign-in ensures the owner tenant record (best effort). Login rate limit moved to
  `g:rl:login:<sha256(ip)>`; scan lock is `<tenant prefix>:lock:scan` (unchanged key for the
  owner). Static tests: only the keys module reads `REDIS_PREFIX` (temporary exception
  `lib/dashboard/device-bridge.ts`, removed with the bridge in 2c-ii-b-ii); no key builder uses `t`/`g` as a
  first segment. Routes still use `getDeps()`; A2 resolves the tenant from the principal (device routes do since A2-i).
- **A2** Global indexes (`g:devtok` with owner fallback, `g:pair`, `g:oauth`, `g:ticket`,
  `g:push`, `g:fcm`); `withPrincipal` resolves the tenant; delete the legacy Google aliases.
  **A2-i done 2026-12-01 (`crew/devtok-index`):** `lib/platform/device-tokens.ts`
  (`g:devtok:<sha256(token)>` → `{ tenantId, deviceId }`; NX backfill never repoints; revoke
  deletes only an entry that still names this device/tenant); `DevicesRepo` writes it when its
  tenant id is known and still writes the per-prefix index (rollback-safe; drop it in a later
  slice). `lib/tenancy.ts`: `resolveDeviceToken` reads the global entry, loads the tenant record
  (unknown, `deleting` or mismatched → refused), then checks the device record's `revoked` and
  token hash under that tenant's prefix, so an entry alone never authenticates; on a miss or failed
  check it falls back to the legacy owner index only and backfills (repairing an unreadable entry or
  one for the same device, never repointing another device's). `withDevice`/`withPrincipal` hand handlers the
  resolved tenant's deps (`Principal.deps`); sessions resolve to the owner tenant (`ownerTenantDeps`:
  owner record cached per process; legacy scope, retried after 60 s, if it is unreadable; built from
  the record once the owner is moved off the legacy prefix); pairing creates
  owner devices through the owner tenant.
  **A2-ii done 2026-12-03 (`crew/pair-index`):** `lib/platform/pair-codes.ts`
  (`g:pair:<sha256(code)>` → `{ tenantId, label }`, TTL, GETDEL; per-IP limit `g:rl:pair:<sha256(ip)>`)
  and `lib/pairing.ts`: owner pair-code route and dashboard action mint global codes for the owner
  tenant; the pair route creates the device in the tenant the code names (`depsForTenant`: unknown,
  `deleting` or mismatched tenant → 401, code used up). Owner codes minted before A2-ii, or while the
  owner record is unreadable, still redeem from the legacy owner key into the owner tenant only;
  the two stores never mint the same live digits. API unchanged.
  **A2-iii done 2026-12-05 (`crew/oauth-legs`):** `lib/platform/connect-legs.ts`
  (`g:ticket:<sha256(ticket)>`, 5 min, and `g:oauth:<sha256(state)>`, 10 min → `{ tenantId,
  connectorId }`, GETDEL; an unreadable entry is destroyed and never falls back) and
  `lib/connecting.ts`. The connect POST and the dashboard Connect button mint for the owner tenant;
  `GET /api/connections/:id/connect?ticket=` opens the provider for the tenant the ticket names
  (refused for another connector or a missing/`deleting` tenant). Every OAuth flow writes its state
  through `issueOAuthState` (static test): PKCE verifier under the tenant prefix, global entry
  naming tenant + connector. Both callbacks (`/api/connections/:id/callback`, `/api/google/callback`)
  take the tenant from that entry only, refuse an entry for another connector (and burn its state),
  and destroy the tenant's state whatever the outcome (cancelled callbacks too). Tickets/states
  minted before the release, or while the owner record is unreadable, still work from the owner's
  legacy prefix, owner tenant only. `/api/google/connect` (alias) deleted; `GoogleTokenStore` lost
  its ticket/state wrappers. Before customers can connect (A3): `GOOGLE_ALLOWED_EMAIL` and
  `MICROSOFT_ALLOWED_EMAIL` are brain-wide and must apply to the owner tenant only (done in A3-i), or every
  customer connect returns `wrong_account`.
  **A2-iv done 2026-12-09 (`crew/push-index`):** `lib/platform/push-targets.ts`
  (`g:push:<sha256(endpoint)>` / `g:fcm:<sha256(token)>` → `{ tenantId, deviceId }`). `WebPushStore`
  and `DevicesRepo` (given the tenant id and a tenant → prefix lookup by `tenantDeps` and the owner
  branch of `ownerTenantDeps`) claim the entry on register, first clearing the target from whichever
  device held it in any tenant (only while that device still holds exactly it); a new target, clear,
  revoke, an FCM-invalid token or a push-service gone drop only this device's own entry. Before
  every send (`deliverWebPush`, `pushTokens` for FCM alerts, the command nudge) the entry is checked:
  a target another device claimed since is refused and its stale copy dropped, so a failed release
  still never leaks alerts. No entry (targets from before A2-iv) = unclaimed, delivered as before.
  The legacy scope (tenant id null: cron, or an unreadable owner record) matches on device id; it
  writes no claim and deletes a foreign one only after its holder really lost the target. The
  per-prefix `webpush:ep:` index and the `setFcmToken` de-dup still run (rollback-safe). A failing
  claim check skips that FCM token for that alert (the nudge, which carries no content, sends anyway).
  API unchanged. Known narrow race: a send-time drop can remove a target the same device re-registered
  in between; its next registration restores it. A2 is done except removing `/api/google/callback`: it is the
  registered Google redirect URI, so deleting it needs the owner to change the URI in Google Cloud
  first (`[needs-human]`).
- **A3** Google sign-in, invite codes, v2 sessions, per-tenant profile, session-auth
  pair-code, platform connector-request queue.
  **A3-i done 2026-12-12 (`crew/owner-allowlist`):** `GOOGLE_ALLOWED_EMAIL` and
  `MICROSOFT_ALLOWED_EMAIL` apply to the owner tenant only (`lib/connectors/allowed-account.ts`,
  `accountAllowlist` → `owner` / `none` / `unsure`). `owner`: the legacy scope or any tenant on the
  legacy prefix, and the tenant `g:owner` names on any prefix; any other mailbox is `wrong_account`
  (the page names the allowed address, owner only). `none`: a tenant that is provably a customer
  (id, `${root}:t:<id>` prefix, `g:owner` names someone else) connects its own mailbox. `unsure`:
  a customer-shaped tenant while `g:owner` is unreadable or missing (logged) → `failed` before the
  provider is called, with no detail, so the owner's address is never shown to a customer.
  **A3-ii done 2026-12-13 (`crew/gmail-ident`):** one Google account per tenant
  (`lib/platform/connected-accounts.ts`, `g:ident:gmail:<sha256(sub)>` → `{ tenantId, at }`). The
  Google callback reads `sub` from the ID token the token endpoint returned (issuer, audience,
  expiry and format checked; no signature check, OIDC Core §3.1.3.7; no usable token → `failed`),
  claims the entry (SET NX) before saving, and stores only the hash on the connection
  (`StoredConnection.accountId`). Another tenant's entry → new result `account_taken` (409, no
  detail); an unreadable entry refuses too. A claim is taken over only when its holder has provably
  lost the account (its `g:tenant` record absent or readable as `deleting`, or its Google
  connection absent or readable and naming another account; `ConnectionStore.inspect`) and the
  claim is over 10 minutes old (a holder re-claiming refreshes it). Never from the owner tenant;
  anything unreadable (`g:owner`, the tenant record, the connection) or any error keeps the claim. A customer is also refused the owner's mailbox when the
  owner's connection predates A3-ii (no `accountId`, same address) or matches `GOOGLE_ALLOWED_EMAIL`.
  Disconnect releases the entry after the revoke attempt (a Google revoke kills the whole grant);
  switching accounts releases the old one; a failed save releases a claim it just made. The stored
  refresh token is reused only for the same account. The legacy owner scope (no tenant id) doesn't
  claim. Flows get the platform base as a third `complete` argument; without it a customer flow
  never takes over and refuses. Known narrow race: a tenant's own concurrent disconnect and
  reconnect can leave its connection without an entry until the next connect.
  **A3-iii done 2026-12-14 (`crew/ms-ident`):** one Microsoft account per tenant
  (`g:ident:microsoft:<sha256(id)>`). The Outlook callback reads Graph `/me`
  (`$select=id,mail,userPrincipalName`) with the fresh access token and keys on the user object `id`
  (a GUID for work/school, up to 16 hex for personal accounts, left-padded to 16; lower-cased; anything else → `failed`,
  nothing saved, with or without `MICROSOFT_ALLOWED_EMAIL`, so the old "connect without a label"
  fallback is gone). The claim, owner protection (`MICROSOFT_ALLOWED_EMAIL` and the owner's
  pre-A3-iii Outlook connection by address; an old owner connection with neither id nor address
  refuses every customer until the owner reconnects), orphan takeover, release on disconnect / account switch /
  failed save, and the legacy-scope exemption are the Google rules, now shared in
  `lib/connectors/account-claims.ts` (the Google flow uses it too, unchanged behaviour). No ID token:
  the scopes stay `offline_access User.Read Mail.Read` (no `openid`). Microsoft has no revoke, so
  disconnect releases right after deleting the token. The Outlook address (`mail`/UPN) is not
  verified (an Entra admin can set it), so it is only a label and a refusal signal; nothing is
  ever granted on it.
  **A3 invites done 2026-12-15 (`crew/invite-codes`):** `lib/platform/invites.ts`
  (`g:invite:<sha256(code)>` → `{ createdAt, expiresAt, note }`, TTL 1–30 days, default 7, SET NX,
  single use by GETDEL; an unreadable or past-`expiresAt` entry admits nobody and is destroyed;
  redeem limit per IP at `g:rl:invite:<sha256(ip)>`). Codes are 12 Crockford base32 characters
  (60 bits) shown as `XXXX-XXXX-XXXX`; entry ignores case, spaces and dashes and reads O/I/L as
  0/1/1. `signupMode()` reads `SIGNUP_MODE`: only `open` opens sign-up, anything else is `invite`.
  Owner-secret `POST /api/invites` mints (with an optional owner-only note, never customer personal
  data) and `DELETE` revokes. `INVITE_REDEEM_MAX_ATTEMPTS` (10 per 15 min) is for the sign-in slice
  to enforce; it must also handle callers with no IP header sharing one bucket. A code names
  no tenant; sign-in will consume it right before creating the tenant (a failed create burns the
  code; the owner mints another). There is no listing, by design. Nothing consumes codes yet.
  **A3 per-tenant profile, slice 1 done 2026-12-16 (`crew/tenant-profile`):** `lib/profile.ts`
  (`<prefix>:settings:profile` → `{ name?, timezone?, updatedAt }`, `TenantDeps.profile`). Owner
  defaults are `OWNER_NAME`/`OWNER_TIMEZONE` (legacy prefix, or a `t:` prefix that `g:owner` names);
  every other tenant, and any tenant whose owner check can't be read, gets no name and `UTC`, never
  the owner's values. Names are letters, spaces and `. , ' ’ -` only (≤ 60, no newlines or control
  characters) because they go into prompts; zones must be IANA names. `prompts/operating-system.md`
  says `{{OWNER_NAME}}` (filled per tenant, "the owner" when unset, so the block stays cacheable per
  tenant). `/api/ask` (runtime context, clock, zone-less tool dates), briefs and Top 5, the email scan
  and calendar-invite read-backs read the profile (`resolve()`: a store failure gives that tenant's
  defaults). **Account screen done 2026-12-21 (`crew/account-profile`):** `/dashboard/account`
  sets name and zone (server action, owner session, `lib/dashboard/account.ts`; validated before any
  write; only changed fields are written, so the owner's env defaults aren't pinned; resolved through
  `ownerTenantDeps`). Customer sign-up seeds it (profile at sign-up, `crew/signup-profile`).
  **A3 per-tenant transcription vocabulary done 2026-12-18 (`crew/transcribe-vocab`):**
  `/api/transcribe` passes the caller's tenant hint per request (`transcriptionVocabulary`,
  `TranscribeOptions.vocabulary` replaces the provider's built-in list; `transcriberFromEnv` no
  longer bakes `TRANSCRIBE_VOCABULARY` in). Owner tenant: `TRANSCRIBE_VOCABULARY`, else SideKiqq +
  the owner's profile name. Every other tenant, or one whose owner check (`ProfileStore.kind()`) or
  profile can't be read: SideKiqq + its own profile name only. Terms are trimmed, de-duplicated,
  ≤ 100 characters, at most 50.
  **A3 connector-request queue done 2026-12-17 (`crew/connreq-queue`):**
  `lib/platform/connector-requests.ts` (`ConnectorRequestQueue` on `PlatformDeps.connectorRequests`).
  Every tenant's `request_connector` asks and the owner's `POST /api/connector-requests` go to
  `g:connreq` (row = request + `tenant: sha256(tenantId) | null` + `fromOwner`); the per-tenant
  `ConnectorRequestsRepo` is gone. Owner = the legacy scope, the legacy prefix, or the tenant
  `g:owner` names; an unreadable `g:owner` labels a tenant a customer (its own hash, nothing
  leaks). De-dup and reopen checks are per requester. Caps: owner 50 open, customer 10, queue 500
  (`queue_full`, no count in the message). `listForTenant` gives a customer its own rows without
  note, PR link, hash or source (no customer route until sessions). The owner's legacy
  `<root>:connector_requests` rows are copied in once (ids kept, `g:connreq:imported` marker,
  60 s `import-lock`); the old hash stays for rollback and is no longer written.
  **A3 v2 sessions done 2026-12-20 (`crew/v2-sessions`):** the cookie is `__Host-skq_session`
  = `v2.<sessionId>.<sig>` (`lib/dashboard/session.ts`; id = 32 random bytes; HMAC over `v2.<id>`
  with `SESSION_SECRET`, checked at the edge only). The session is the record
  `g:sess:<sha256(id)>` → `{ v: 2, role: "owner", tenantId, createdAt, idleExpiresAt,
  absoluteExpiresAt }` (`lib/platform/sessions.ts`), TTL = idle expiry. Idle expiry is 30 days and
  slides on use at most once a day (one write); nothing lives past 90 days from sign-in (the cookie's
  own `Expires` is that cap). Revoking writes `g:sess:revoked:<hash>` first, then deletes the record,
  so a slide that raced the revoke and wrote the record back is still refused. Any store error, a
  malformed record, or one claiming more than is ever issued or created in the future (5 min
  clock-skew allowance) refuses the session. `withPrincipal` runs the same-origin check before it
  loads (and slides) the record. `currentSession`/`hasOwnerSession` (pages, server actions), `requireOwnerOrSession`
  (owner routes) and `authenticatePrincipal` (`withPrincipal`) load the record; the edge guard still
  checks only the signature, so a revoked cookie reaches a page and is redirected there. Owner
  sign-in writes the record with the owner tenant's id (null if `ensureOwnerTenant` failed) and sets
  no cookie if the write fails; sign-out revokes it (and still cleans up the browser's `web` device
  when the record was already gone; each step runs even if the other fails) and clears the cookie
  with the `__Host-` attributes (`Secure`, `Path=/`; a bare delete-by-name is ignored by browsers), and
  the old `skq_session` cookie too. Signing in again over a live session revokes the old one first. Revoking a `web`
  device revokes its session record (the per-tenant `web-sessions` index entry now carries
  `s: sha256(sessionId)`; older entries fall back to the ended marker). The per-browser `web` device
  map is still keyed by the session id (`SessionInfo.nonce`) and lives as long as the 90-day cap.
  v1 cookies are refused: the owner signs in once more after deploy. No API changes. Not yet:
  sweeping a `web` device as soon as its
  session idles out (today: at the 90-day cap, or on sign-out/revoke).
  **A3 session-auth pair-code done 2026-12-22 (`crew/session-pair-code`):** `POST /api/devices/pair-code`
  accepts the dashboard session as well as the owner secret (`requireOwnerOrSessionTenant` in
  `lib/auth.ts`: an `Authorization` header must be the owner secret and never falls back to the
  cookie; a session write needs the fail-closed same-origin check before the session is read; a
  device token is 401). The tenant comes from the credential only (sessions are owner-only, so the
  owner tenant until Google sign-in; that slice changes the one line in `requireOwnerOrSessionTenant`).
  Middleware lets the cookie reach exactly that path. The Devices screen posts to the route from the
  browser (`createPairCode` in `lib/dashboard/browser-api.ts`); the `createPairCodeAction` server
  action is gone. Codes stay 6 digits. `requireOwnerOrSession` now also accepts an `Origin` equal to
  `APP_URL` (as `requireSameOrigin` already did), so owner routes work behind a proxy too.
  **A3 sign out everywhere done 2026-12-23 (`crew/sign-out-everywhere`):** Account screen
  "Signed-in browsers" card (server action `signOutEverywhereAction`, owner session) →
  `signOutEverywhere` (`lib/dashboard/owner.ts`): `revokeAllSessions` writes the cutoff
  `g:sess:cutoff:owner` first (refuses every owner session created at or before it, including ones
  issued before the index existed; never moves back; a failed write changes nothing and the screen
  says so), then revokes each session in `g:sess:index:owner` (written best effort at sign-in,
  pruned of entries past their cap, entry dropped on revoke); `endAllWebSessions`
  (`lib/dashboard/web-device.ts`) then ends every browser in the tenant's `web-sessions` index
  (ended markers), revokes its `web` device and push subscription, and any `web` device the index
  missed, one device's error never stopping the rest; this browser's cookie is cleared and it goes
  to `/login`. A browser that loaded its session before the cutoff and mints its device after
  re-checks (`sessionSignedOutSince`: revoked marker or cutoff, fails closed) and gets no live
  device. Paired native devices keep their tokens. The index is per role (one owner) rather than per
  tenant until customer sessions exist; `revokeSessionHash` drops from the owner index only.
  Accepted: a sign-in racing the click on an instance whose clock runs ahead of the one writing
  the cutoff can survive (needs `OWNER_SECRET` and clock skew); an unreadable cutoff refuses every
  sign-in until `g:sess:cutoff:owner` is deleted by hand. No API changes.
  **A3 Google sign-in slice 1 (owner) done 2026-12-24 (`crew/google-signin-owner`):**
  `lib/dashboard/google-signin.ts`, off unless `GOOGLE_SIGNIN=on` (the owner adds
  `${APP_URL}/auth/google/callback`, or `GOOGLE_SIGNIN_REDIRECT_URI`, to the OAuth client first).
  Its own OIDC flow: `openid email profile`, PKCE S256, `state`, `nonce`, `prompt=select_account`;
  no Gmail access. Starts are server actions (login page "Sign in with Google"; Account screen
  "Link Google account", owner session), limited per IP (`g:rl:signin`, 20 per 15 min). The state
  `g:signin:<sha256(state)>` (GETDEL, 10 min, `lib/platform/signin-states.ts`) holds the nonce, PKCE
  verifier, sha256 of the `__Host-skq_signin` binding cookie (SameSite=Lax, so it survives Google's
  cross-site redirect; a callback from any other browser is `invalid`), and for linking the session's
  `sessionHash` and ended-marker handle. The callback consumes the state first, exchanges the code,
  checks the ID token (iss, aud/azp, exp, iat, nonce, `email_verified`; no signature check, it came
  from the token endpoint, OIDC Core §3.1.3.7). Link: the starting session must still be live
  (`liveSessionByHash`: record, revoked marker, cutoff) and not ended (marker), then
  `g:ident:google:<sha256(sub)>` is claimed for the owner tenant (`lib/platform/signin-identities.ts`;
  another tenant's entry → `taken`) and `<prefix>:settings:signin:google` → `{ accountId, email,
  linkedAt }` written; a different previous account is released; a concurrent rewrite of the record
  makes this link release its claim. Sign-in: both the global entry (owner tenant) and the tenant
  record must name the account, the owner tenant must be active, then an ordinary v2 owner session is
  issued. Any other Google account is `not_linked` (customer sign-up comes next). Unlink deletes the
  global entry first. The session cookie stays SameSite=Strict, so the callback answers with a small
  same-origin page (meta refresh, no-referrer, CSP `default-src 'none'`) instead of a 303: the
  navigation it starts is same-site and carries the new cookie. Outcomes are fixed codes on `/login`
  or `/dashboard/account`. Accepted: the Strict cookie isn't sent to the callback, so a Google sign-in
  over a still-live session doesn't revoke the old one (it ages out); a second flow in another tab
  overwrites the binding cookie (the first tab gets `invalid`); "Sign out everywhere" doesn't unlink
  Google (remove it on the Account screen). Unverified in a real browser: the Strict cookie on the
  meta-refresh navigation, and Google from an iOS Home Screen app (§3.3).
  **A3 customer sessions slice 1 done 2026-12-25 (`crew/customer-sessions`):** `lib/platform/sessions.ts`
  records are a union on `role`: `owner` (tenant id nullable, as before) or `customer` (tenant id
  required and a valid `t_…` id, checked before anything is written and again on every read).
  `SessionScope` is `{ role: "owner" }` or `{ role: "customer", tenantId }`; the index and cutoff
  are `g:sess:index:customer:<tenantId>` / `g:sess:cutoff:customer:<tenantId>` (owner keys
  unchanged), so a tenant's "sign out everywhere" and an unreadable cutoff only touch that tenant.
  `revokeSessionHash` reads the record first to drop the entry from its own index (falling back to
  the index being swept, else the owner's); `sessionSignedOutSince` takes the loaded session's scope
  and treats a record naming another scope as signed out. `isOwnerSession` gates every existing
  reader: `currentSession`/`hasOwnerSession` (pages, server actions), `requireOwnerOrSession` and
  `requireOwnerOrSessionTenant` (owner routes), `authenticatePrincipal` (before any `web` device is
  minted) and Google linking. Nothing issues a customer session yet. For the reader slice: the owner
  tenant's id is a `t_…` id too, so resolving a customer session must load the tenant record and
  require `role: "customer"` and `status: "active"`. No API changes.
  **A3 customer session readers slice 1 done 2026-12-26 (`crew/customer-principal`):**
  `sessionTenantDeps` in `lib/tenancy.ts` resolves a loaded session: owner → `ownerTenantDeps`;
  customer → its own tenant only when `g:tenant:<id>` is readable, `role: "customer"`,
  `status: "active"`, and the id is not the one `g:owner` names (null → 401; store errors → 500).
  `authenticatePrincipal` (`withPrincipal`: drafts, approve with the fingerprint, discard, ask,
  transcribe, speak, commitments, commands, alerts, push register) mints the browser's `web` device
  in that tenant and passes `sessionScope(session)` to the post-mint `sessionSignedOutSince` check;
  `requireOwnerOrSessionTenant` (`POST /api/devices/pair-code`) returns that tenant, so its codes pair
  into it. Sign-out reads the session record's scope before revoking and ends the browser's `web`
  device and push subscription in the customer's tenant (also while `deleting`). Pages, server
  actions, owner routes and Google linking still take owner sessions only, and nothing issues
  customer sessions yet. No API changes.
  **Customer session readers slice 2 done 2026-12-30 (`crew/customer-account`):** `currentDashboardPrincipal` /
  `requireDashboardPrincipal` (`lib/dashboard/owner.ts`) give a dashboard screen the session (owner or customer) and
  its tenant's deps through `sessionTenantDeps`; the ended marker is checked where sign-out writes it (legacy scope for
  the owner, the customer's own tenant for a customer). The layout, the Account screen and its profile and
  "sign out everywhere" actions take either role: a customer edits only its own tenant's profile, gets an
  Account-only nav with no counts, no Google sign-in card, and "sign out everywhere" sets only
  `g:sess:cutoff:customer:<tenantId>` and sweeps `web` devices in its own tenant (`signOutEverywhereCustomer`).
  Every other page and server action stays owner-only (`requireOwnerSession`) and sends a signed-in customer to
  `/dashboard/account` without reading anything. No API changes.
  **Customer sign-up slice 1 done 2027-01-01 (`crew/customer-signup`):** `lib/dashboard/google-signin.ts` gets a
  third purpose, `signup`, behind `CUSTOMER_SIGNUP=on` (plus `GOOGLE_SIGNIN=on`; off by default, and it should stay off
  until A6 limits and A7 deletion exist, because a customer session can use `/api/ask` and the other principal routes on
  the platform's keys). The login page shows "Create an account with Google" with an invite-code field
  (`SIGNUP_MODE=invite`); the start checks the code (`isLive`, per-IP `g:rl:invite` limit) without using it up and keeps
  only `inviteHash(code)` in the `g:signin` state. At the callback, a Google account that already has a
  `g:ident:google:` entry just signs in (owner → owner session to `/dashboard`; customer → customer session), whichever
  button started it, and its invite is left alone; the plain sign-in button never creates anything. A new identity on a
  `signup` flow: refused if sign-up was closed meanwhile (`signup_closed`) or the email is the owner's
  `GOOGLE_ALLOWED_EMAIL` (`owner_account`); invite mode consumes the code by hash (`InviteIndex.consumeHash`, GETDEL;
  gone → `invite_invalid`, one code makes one account); then `createCustomerTenant` → `<tenant prefix>:settings:signin:google` link
  record → identity claimed for the new tenant → customer session → `/dashboard/account?done=signed_up`.
  Customer sign-in needs the tenant readable, `active`, `role: "customer"`, not the owner, and its link record naming
  the same account. Tenant record and link record first, claim last: a lost claim (concurrent sign-up with the same Google
  account) or a failed link write leaves an unused tenant nothing points at, never an identity entry pointing at a
  tenant without a link record. `SESSION_SECRET` is checked before the invite is used. Turning `CUSTOMER_SIGNUP` off
  stops new accounts only; existing customers still sign in (a real kill switch belongs with A6). `SIGNUP_MODE=open`
  has no creation cap beyond the per-IP start limit: keep it `invite` until A6. A7 must release `g:ident:google:` entries and may sweep tenants with no link record.
  The login page redirects any signed-in browser (owner → `next`, customer → Account). No API changes.
  **Profile at sign-up done 2027-01-02 (`crew/signup-profile`):** a new customer tenant's profile starts from the ID
  token's `given_name` (else `name`) and the browser's IANA zone (hidden `timezone` field on the sign-up form, filled
  after hydration; `normalizeTimeZone` at start, kept as `timezone` in the `g:signin` state, re-checked at the
  callback). Each field only if `lib/profile.ts` accepts it, on its own; written after the identity claim wins, best
  effort (a failed write logs no values and leaves no name + UTC). Only a tenant this sign-up just created is written:
  an existing account (owner or customer) signing in again never has its profile touched. States from before this
  release (no `timezone`) still complete. The Account screen edits both afterwards.
  Still to come in A3: customer readers for the remaining dashboard pages and server actions.
- **A4** Tenant DEKs and v2 connection AAD.
- **A5** Cron fan-out across tenants.
- **A6** Per-tenant limits and the platform spend cap.
- **A7** Account deletion (+ `KV.scanKeys`).
- **A8** Cross-tenant access-log suite (§3.7) gating every later route.
- Optional: owner data move script (§3.2).

---

## 11. Open questions for the owner

- Invite-only sign-up until Google verification is done: is that right, and who gets invites?
- Who pays model costs per customer, and what daily caps should the first plan have (§3.8)?
- Scan frequency for customers: Vercel Pro cron or a queue (QStash) once there are more than a few
  dozen accounts?
- Should customers be able to pair native devices (watch, medallion) from day one, or web only?
- Domain for the web app (already a `[needs-human]` item); the PWA's `start_url` and Google
  OAuth redirect URIs depend on it.
