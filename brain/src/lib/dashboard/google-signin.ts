import { google } from "googleapis";
import type { Deps } from "../deps";
import { pkcePair, randomToken, safeEqual, sha256 } from "../crypto";
import { config, optional, required } from "../env";
import { isAllowedAccount } from "../connectors/allowed-account";
import { accountIdFor } from "../platform/connected-accounts";
import { INVITE_REDEEM_MAX_ATTEMPTS, InviteIndex, inviteHash, signupMode } from "../platform/invites";
import { globalKey } from "../platform/keys";
import { issueSession, liveSessionByHash, sessionHash, type LoadedSession } from "../platform/sessions";
import { SignInIdentityIndex, SignInLinkStore } from "../platform/signin-identities";
import { consumeSignInState, issueSignInState, SIGNIN_STATE_TTL_SECONDS, type SignInState } from "../platform/signin-states";
import { normalizeProfileName, normalizeTimeZone, ProfileStore } from "../profile";
import { ownerTenantDeps } from "../tenancy";
import { DASHBOARD_PREFIX, LOGIN_PATH, safeNextPath } from "./guard";
import { sessionSecretFromEnv } from "./session";
import { isSessionEndedByMarker, sessionEndedMarker } from "./web-device";

/**
 * "Sign in with Google" (docs/WEBAPP.md §3.3; accounts A3, Google sign-in slice 1: the owner).
 *
 * A small OIDC flow of its own, separate from the Gmail connector: scopes `openid email profile`
 * only, PKCE (S256), `state` and `nonce`, `prompt=select_account`. Signing in never grants mailbox
 * access and connecting Gmail never lets anyone sign in.
 *
 * 1. The owner, signed in with OWNER_SECRET, links a Google account on the Account screen
 *    (purpose `link`). The callback claims `g:ident:google:<sha256(sub)>` for the owner tenant.
 * 2. From then on the login page's "Sign in with Google" (purpose `signin`) gives a linked account
 *    an owner session (the same v2 session OWNER_SECRET gives).
 * 3. Customer sign-up (purpose `signup`, accounts A3 customer sign-up slice 1), only while
 *    `CUSTOMER_SIGNUP=on` as well: the login page takes an invite code (`SIGNUP_MODE=invite`, the
 *    default; checked and rate-limited per IP before Google, only its hash kept in the state), and
 *    at the callback a Google account with no `g:ident:google:` entry gets a new customer tenant:
 *    invite consumed → `createCustomerTenant` → the tenant's own link record written → identity
 *    claimed for it → a customer session. A Google account that already has an account just signs
 *    in (its invite is left alone). The owner's `GOOGLE_ALLOWED_EMAIL` account can't sign up.
 *    The new tenant's profile starts from the ID token's `given_name` (else `name`) and the time
 *    zone the login page read from the browser, each only when `lib/profile.ts` accepts it, best
 *    effort (a failed write leaves the customer defaults; the Account screen edits both).
 * 4. Sign-in (`signin` or `signup`) with a Google account whose entry names a customer tenant gives
 *    a customer session for it, when the tenant is active, `role: "customer"`, not the owner, and
 *    its own link record names the same account. Any other Google account is `not_linked`.
 *
 * Off unless `GOOGLE_SIGNIN=on` (the owner must first add the callback,
 * `${APP_URL}/auth/google/callback` or `GOOGLE_SIGNIN_REDIRECT_URI`, to the Google OAuth client).
 * `CUSTOMER_SIGNUP` stays off until per-tenant limits (A6) and account deletion (A7) exist: a
 * customer session can use `/api/ask` and the other principal routes on the platform's keys.
 * Turning `CUSTOMER_SIGNUP` off stops new accounts only: existing customers still sign in and their
 * sessions keep working. A failure after the tenant record is written (link write failed, claim
 * lost to a concurrent sign-up) leaves an empty customer tenant no identity points at; nothing can
 * sign in to it.
 *
 * Cookies: Google's redirect back is a cross-site navigation, so the `__Host-skq_signin` binding
 * cookie is SameSite=Lax (sent on that top-level GET) while the session cookie stays Strict (not
 * sent). Linking therefore checks the starting session by its hash (`liveSessionByHash`), and the
 * callback lands the browser on a same-site page that moves on, so the Strict cookie it just set
 * is sent on the next request.
 *
 * The ID token is taken straight from Google's token endpoint over TLS in exchange for our code
 * (client secret + PKCE verifier), so its signature is not checked (OIDC Core §3.1.3.7); issuer,
 * audience, `azp`, expiry, issue time, nonce and `email_verified` are.
 */

export const SIGNIN_COOKIE = "__Host-skq_signin";
export const SIGNIN_SCOPES = ["openid", "email", "profile"] as const;
export const SIGNIN_START_MAX = 20;
export const SIGNIN_START_WINDOW_SECONDS = 15 * 60;
const MAX_NEXT_LENGTH = 512; // signin-states.ts
const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";

export function signInCookieOptions() {
  return { httpOnly: true, secure: true, sameSite: "lax" as const, path: "/", maxAge: SIGNIN_STATE_TTL_SECONDS };
}
export function clearedSignInCookieOptions() {
  return { ...signInCookieOptions(), maxAge: 0 };
}

export function googleSignInEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.GOOGLE_SIGNIN === "on" && !!env.GOOGLE_CLIENT_ID && !!env.GOOGLE_CLIENT_SECRET;
}

/** Customer sign-up: Google sign-in must be on and `CUSTOMER_SIGNUP` exactly `on`. */
export function customerSignUpEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return googleSignInEnabled(env) && env.CUSTOMER_SIGNUP === "on";
}

/** Where a signed-in customer lands (their only screen for now; lib/dashboard/owner.ts CUSTOMER_HOME_PATH). */
const CUSTOMER_HOME = `${DASHBOARD_PREFIX}/account`;

export function signInRedirectUri(): string {
  return optional("GOOGLE_SIGNIN_REDIRECT_URI") ?? `${config.appUrl()}/auth/google/callback`;
}

/** Exchanges the code for tokens and returns the ID token (null if Google sent none). Injectable for tests. */
export type CodeExchange = (args: { code: string; verifier: string; redirectUri: string }) => Promise<string | null>;

export const googleCodeExchange: CodeExchange = async ({ code, verifier, redirectUri }) => {
  const client = new google.auth.OAuth2(required("GOOGLE_CLIENT_ID"), required("GOOGLE_CLIENT_SECRET"), redirectUri);
  const { tokens } = await client.getToken({ code, codeVerifier: verifier, redirect_uri: redirectUri });
  // The access token (openid/email/profile only) is not kept.
  return tokens.id_token ?? null;
};

// ------------------------------------------------------------------------------ start

export type StartResult =
  | { ok: true; url: string; browser: string }
  | { ok: false; error: "disabled" | "rate_limited" | "failed" | "signup_closed" | "invite_invalid" };

/**
 * Begins a flow: writes the single-use state and returns Google's URL plus the value for this
 * browser's `__Host-skq_signin` cookie (the caller sets it with `signInCookieOptions()`).
 * `link` needs the signed-in owner session that asked (callers check it first).
 */
export async function startGoogleSignIn(
  deps: Deps,
  opts:
    | { purpose: "signin"; next: string | null; ip: string }
    | { purpose: "link"; session: LoadedSession; ip: string }
    | { purpose: "signup"; invite: string | null; ip: string; timezone?: string | null },
): Promise<StartResult> {
  if (!googleSignInEnabled()) return { ok: false, error: "disabled" };
  if (opts.purpose === "signup" && !customerSignUpEnabled()) return { ok: false, error: "signup_closed" };
  try {
    const attempts = await deps.kv.incrWithTtl(globalKey("rl", "signin", sha256(opts.ip || "unknown")), SIGNIN_START_WINDOW_SECONDS);
    if (attempts > SIGNIN_START_MAX) return { ok: false, error: "rate_limited" };
    let session: string | null = null;
    let ended: string | null = null;
    let tenantId: string | null = null;
    if (opts.purpose === "link") {
      if (opts.session.role !== "owner") return { ok: false, error: "failed" };
      tenantId = await deps.tenants.ownerTenantId();
      if (!tenantId) return { ok: false, error: "failed" };
      session = sessionHash(opts.session.nonce);
      ended = sessionEndedMarker(opts.session);
    }
    let invite: string | null = null;
    if (opts.purpose === "signup" && signupMode() === "invite") {
      // A friendly check before Google (doesn't use the code up); the callback consumes it.
      const invites = new InviteIndex(deps.kv, deps.clock);
      if ((await invites.recordAttempt(opts.ip || "unknown")) > INVITE_REDEEM_MAX_ATTEMPTS) return { ok: false, error: "rate_limited" };
      invite = inviteHash(opts.invite);
      if (!invite || !(await invites.isLive(opts.invite))) return { ok: false, error: "invite_invalid" };
    }
    const browser = randomToken(32);
    const nonce = randomToken(32);
    const pkce = pkcePair();
    const record: SignInState = {
      purpose: opts.purpose,
      nonce,
      verifier: pkce.verifier,
      browser: sha256(browser),
      next: opts.purpose === "signin" ? shortNext(opts.next) : opts.purpose === "signup" ? CUSTOMER_HOME : DASHBOARD_PREFIX,
      session,
      ended,
      tenantId,
      invite,
      // An unusable zone is dropped, not refused: sign-up still works and the customer gets UTC.
      timezone: opts.purpose === "signup" ? normalizeTimeZone(opts.timezone) : null,
      createdAt: deps.clock().toISOString(),
    };
    const state = await issueSignInState(deps.kv, record);
    const url = new URL(AUTH_ENDPOINT);
    url.searchParams.set("client_id", required("GOOGLE_CLIENT_ID"));
    url.searchParams.set("redirect_uri", signInRedirectUri());
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", SIGNIN_SCOPES.join(" "));
    url.searchParams.set("state", state);
    url.searchParams.set("nonce", nonce);
    url.searchParams.set("code_challenge", pkce.challenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("prompt", "select_account");
    return { ok: true, url: url.toString(), browser };
  } catch (err) {
    console.error("[signin] start failed", err instanceof Error ? err.message : "unknown error");
    return { ok: false, error: "failed" };
  }
}

/** `safeNextPath`, or the dashboard when the path is too long to keep in the state. */
function shortNext(raw: string | null): string {
  const next = safeNextPath(raw);
  return next.length <= MAX_NEXT_LENGTH ? next : DASHBOARD_PREFIX;
}

// ------------------------------------------------------------------------------ ID token

const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const SUB_RE = /^[A-Za-z0-9_-]{1,255}$/;
const CLOCK_SKEW_MS = 5 * 60_000;

/**
 * The verified identity in an ID token from Google's token endpoint, or null. Checks issuer,
 * audience (and `azp` when present or when `aud` lists several), expiry, issue time, the nonce we
 * sent and `email_verified`. `name` is the `given_name` claim (else `name`) when `lib/profile.ts`
 * accepts it as a profile name, else null; it never decides whether the token is usable.
 */
export function verifySignInIdToken(
  idToken: string | null | undefined,
  clientId: string,
  nonce: string,
  nowMs: number,
): { sub: string; email: string; name: string | null } | null {
  if (typeof idToken !== "string" || idToken.length > 8192) return null;
  const [, payload, ...rest] = idToken.split(".");
  if (payload === undefined || rest.length !== 1) return null;
  let c: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    c = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof c.iss !== "string" || !GOOGLE_ISSUERS.has(c.iss)) return null;
  const aud = c.aud;
  if (!(aud === clientId || (Array.isArray(aud) && aud.includes(clientId)))) return null;
  if ((Array.isArray(aud) || c.azp !== undefined) && c.azp !== clientId) return null;
  if (typeof c.exp !== "number" || c.exp * 1000 + CLOCK_SKEW_MS < nowMs) return null;
  if (typeof c.iat !== "number" || c.iat * 1000 - CLOCK_SKEW_MS > nowMs) return null;
  if (typeof c.nonce !== "string" || !safeEqual(c.nonce, nonce)) return null;
  if (c.email_verified !== true && c.email_verified !== "true") return null;
  if (typeof c.sub !== "string" || !SUB_RE.test(c.sub)) return null;
  if (typeof c.email !== "string" || c.email.length === 0 || c.email.length > 320) return null;
  return { sub: c.sub, email: c.email, name: normalizeProfileName(c.given_name) ?? normalizeProfileName(c.name) };
}

// ------------------------------------------------------------------------------ callback

export type SignInErrorCode =
  | "cancelled"
  | "invalid"
  | "expired"
  | "failed"
  | "not_linked"
  | "taken"
  | "session"
  | "signup_closed"
  | "invite_invalid"
  | "owner_account";
type Purpose = SignInState["purpose"];
export type CompleteOutcome =
  | { kind: "signed_in"; role: "owner" | "customer"; created: boolean; to: string; session: { value: string; expiresAt: Date } }
  | { kind: "linked" }
  | { kind: "error"; purpose: Purpose | null; code: SignInErrorCode };

const fail = (purpose: Purpose | null, code: SignInErrorCode): CompleteOutcome => ({ kind: "error", purpose, code });

/** Where the browser goes next. Only fixed outcome codes go in the query. */
export function outcomeDestination(o: CompleteOutcome): string {
  if (o.kind === "signed_in") return o.to;
  if (o.kind === "linked") return `${DASHBOARD_PREFIX}/account?done=google_linked`;
  if (o.purpose === "link") return `${DASHBOARD_PREFIX}/account?error=google_${o.code}`;
  return `${LOGIN_PATH}?error=google_${o.code}`;
}

/**
 * Google's redirect back (`GET /auth/google/callback`). The state is consumed first, whatever
 * happens next. Never throws. On `signed_in` the caller sets the session cookie.
 */
export async function completeGoogleSignIn(
  deps: Deps,
  input: { query: URLSearchParams; browser: string | undefined },
  exchange: CodeExchange = googleCodeExchange,
): Promise<CompleteOutcome> {
  let purpose: Purpose | null = null;
  try {
    const stateParam = input.query.get("state");
    const record = stateParam ? await consumeSignInState(deps.kv, stateParam) : null;
    purpose = record?.purpose ?? null;
    if (input.query.get("error")) return fail(purpose, "cancelled");
    if (!record) return fail(null, stateParam ? "expired" : "invalid");
    const code = input.query.get("code");
    if (!code || code.length > 2048) return fail(purpose, "invalid");
    if (!input.browser || !safeEqual(sha256(input.browser), record.browser)) return fail(purpose, "invalid");
    if (!googleSignInEnabled()) return fail(purpose, "failed");

    const now = deps.clock();
    const idToken = await exchange({ code, verifier: record.verifier, redirectUri: signInRedirectUri() });
    const identity = verifySignInIdToken(idToken, required("GOOGLE_CLIENT_ID"), record.nonce, now.getTime());
    if (!identity) {
      console.error("[signin] callback: no usable ID token; refusing");
      return fail(purpose, "failed");
    }
    const accountId = accountIdFor(identity.sub);
    const ownerId = await deps.tenants.ownerTenantId();
    const index = new SignInIdentityIndex(deps.kv, () => now.getTime());

    if (record.purpose === "link") {
      if (!ownerId || record.tenantId !== ownerId || !record.session || !record.ended) return fail(purpose, "failed");
      // The same checks requireOwnerSession makes, by hash: record live (not revoked, not cut off)
      // and this browser not signed out / its `web` device not revoked (ended marker; `deps` is the
      // scope requireOwnerSession checks it in).
      const live = await liveSessionByHash(deps.kv, record.session, now);
      if (!live || live.role !== "owner" || (await isSessionEndedByMarker(deps, record.ended))) return fail(purpose, "session");
      const owner = await ownerTenantDeps(deps);
      if (owner.tenant.id !== ownerId) return fail(purpose, "failed");
      const links = new SignInLinkStore(deps.kv, owner.tenant.prefix);
      const previous = await links.get();
      const claim = await index.claim(accountId, ownerId);
      if (claim === "taken") return fail(purpose, "taken");
      if (claim === "unreadable") return fail(purpose, "failed");
      try {
        await links.set({ accountId, email: identity.email, linkedAt: now.toISOString() });
      } catch (err) {
        if (claim === "claimed") await index.release(accountId, ownerId).catch(() => undefined);
        throw err;
      }
      // A concurrent link or unlink may have rewritten the record since: if it no longer names this
      // account, let go of our claim so no orphan entry is left behind.
      const after = await links.get().catch(() => null);
      if (!after || after.accountId !== accountId) {
        if (claim === "claimed") await index.release(accountId, ownerId).catch(() => undefined);
        return fail(purpose, "failed");
      }
      if (previous && previous.accountId !== accountId) {
        await index.release(previous.accountId, ownerId).catch((err: unknown) => {
          console.error("[signin] previous Google sign-in not released", err instanceof Error ? err.message : "unknown error");
        });
      }
      return { kind: "linked" };
    }

    // purpose "signin" or "signup": an existing account signs in, whichever button started it.
    const entry = await index.lookup(accountId);
    if (entry === "unreadable") return fail(purpose, "failed");
    if (entry !== null) {
      if (ownerId && entry.tenantId === ownerId) return await signInOwner(deps, record, accountId, ownerId, now);
      return await signInCustomer(deps, record.purpose, accountId, entry.tenantId, ownerId, now, false);
    }
    if (record.purpose !== "signup") return fail(purpose, "not_linked");
    return await signUpCustomer(deps, record, identity, accountId, index, now);
  } catch (err) {
    console.error("[signin] callback failed", err instanceof Error ? err.message : "unknown error");
    return fail(purpose, "failed");
  }
}

async function signInOwner(deps: Deps, record: SignInState, accountId: string, ownerId: string, now: Date): Promise<CompleteOutcome> {
  const purpose = record.purpose;
  const tenant = await deps.tenants.get(ownerId);
  if (!tenant || tenant.status !== "active" || tenant.role !== "owner") return fail(purpose, "failed");
  const owner = await ownerTenantDeps(deps);
  if (owner.tenant.id !== ownerId) return fail(purpose, "failed");
  const link = await new SignInLinkStore(deps.kv, owner.tenant.prefix).get();
  if (!link || link.accountId !== accountId) return fail(purpose, "not_linked");
  const secret = sessionSecretFromEnv();
  if (!secret) return fail(purpose, "failed");
  const issued = await issueSession(deps.kv, secret, { role: "owner", tenantId: ownerId, now });
  // A sign-up flow's `next` is the customer home; the owner goes to the dashboard instead.
  const to = purpose === "signup" ? DASHBOARD_PREFIX : safeNextPath(record.next);
  return { kind: "signed_in", role: "owner", created: false, to, session: { value: issued.value, expiresAt: issued.session.expiresAt } };
}

/**
 * A customer session for `tenantId`, only when its record is readable, active, `role: "customer"`,
 * not the owner tenant, and its own link record names this account (both sides must agree, as for
 * the owner). The same checks `sessionTenantDeps` makes when the session is used.
 */
async function signInCustomer(
  deps: Deps,
  purpose: Purpose,
  accountId: string,
  tenantId: string,
  ownerId: string | null,
  now: Date,
  created: boolean,
): Promise<CompleteOutcome> {
  if (tenantId === ownerId) return fail(purpose, "failed");
  const tenant = await deps.tenants.get(tenantId);
  if (!tenant) return fail(purpose, "not_linked");
  if (tenant.role !== "customer" || tenant.status !== "active") return fail(purpose, "failed");
  const link = await new SignInLinkStore(deps.kv, tenant.prefix).get();
  if (!link || link.accountId !== accountId) return fail(purpose, "not_linked");
  const secret = sessionSecretFromEnv();
  if (!secret) return fail(purpose, "failed");
  const issued = await issueSession(deps.kv, secret, { role: "customer", tenantId: tenant.id, now });
  const to = created ? `${CUSTOMER_HOME}?done=signed_up` : CUSTOMER_HOME;
  return { kind: "signed_in", role: "customer", created, to, session: { value: issued.value, expiresAt: issued.session.expiresAt } };
}

/** A new Google identity on a `signup` flow: invite → tenant → identity claim → link record → session. */
async function signUpCustomer(
  deps: Deps,
  record: SignInState,
  identity: { sub: string; email: string; name: string | null },
  accountId: string,
  index: SignInIdentityIndex,
  now: Date,
): Promise<CompleteOutcome> {
  const purpose = record.purpose;
  if (!customerSignUpEnabled()) return fail(purpose, "signup_closed");
  // Nothing is used up or created unless a session can be issued at the end.
  if (!sessionSecretFromEnv()) return fail(purpose, "failed");
  // The owner's own Google account belongs on the owner tenant (link it on the Account screen).
  const ownerMailbox = optional("GOOGLE_ALLOWED_EMAIL")?.trim();
  if (ownerMailbox && isAllowedAccount(identity.email, ownerMailbox)) return fail(purpose, "owner_account");
  if (signupMode() === "invite") {
    if (!record.invite) return fail(purpose, "invite_invalid");
    const used = await new InviteIndex(deps.kv, deps.clock).consumeHash(record.invite);
    if (!used) return fail(purpose, "invite_invalid");
  }
  const tenant = await deps.tenants.createCustomerTenant();
  // Link record before the identity claim: a link record in a tenant no entry points at does
  // nothing (sign-in needs both), so no failure here can leave an entry pointing at a tenant
  // without a link record (which would lock that Google account out).
  await new SignInLinkStore(deps.kv, tenant.prefix).set({ accountId, email: identity.email, linkedAt: now.toISOString() });
  const claim = await index.claim(accountId, tenant.id);
  if (claim !== "claimed") {
    // Another sign-up for the same Google account won the race (or the entry is unreadable): this
    // tenant stays unreachable. Trying again signs in to the winner's account.
    console.error("[signin] sign-up lost its identity claim; new tenant left unused");
    return fail(purpose, "failed");
  }
  await seedCustomerProfile(deps, tenant.prefix, { name: identity.name, timezone: record.timezone ?? null });
  return signInCustomer(deps, purpose, accountId, tenant.id, await deps.tenants.ownerTenantId(), now, true);
}

/**
 * The new customer tenant's first profile: the Google name and the browser's time zone, whichever
 * are usable. Best effort: a failure is logged and the account keeps the customer defaults (no
 * name, UTC), which the Account screen can change. Only ever called for a tenant created moments
 * ago by this sign-up, so nothing the customer set is overwritten.
 */
async function seedCustomerProfile(deps: Deps, prefix: string, seed: { name: string | null; timezone: string | null }): Promise<void> {
  // Each field re-checked on its own, so one the store would refuse never costs the other.
  const patch: { name?: string; timezone?: string } = {};
  const name = normalizeProfileName(seed.name);
  const timezone = normalizeTimeZone(seed.timezone);
  if (name) patch.name = name;
  if (timezone) patch.timezone = timezone;
  if (patch.name === undefined && patch.timezone === undefined) return;
  try {
    await new ProfileStore(deps.kv, prefix, async () => "customer", deps.clock).set(patch);
  } catch (err) {
    console.error("[signin] sign-up profile not saved", err instanceof Error ? err.name : "unknown error");
  }
}

/** Fixed login-page texts for `?error=google_<code>` (never echoes the query). */
const LOGIN_ERRORS: Record<string, string> = {
  google_not_linked: "No SideKiqq account uses that Google account. Create one with an invite code, or (owner) sign in with the owner secret and link it on the Account screen.",
  google_signup_closed: "New accounts aren't open on this server yet.",
  google_invite_invalid: "That invite code isn't valid. Check it, or ask for a new one.",
  google_owner_account: "That's the owner's Google account. Sign in with the owner secret and link it on the Account screen.",
  google_cancelled: "Google sign-in was cancelled.",
  google_expired: "That Google sign-in took too long or was already used. Try again.",
  google_invalid: "That Google sign-in didn't start in this browser. Try again.",
  google_failed: "Google sign-in didn't work. Try again in a minute, or use the owner secret.",
  google_disabled: "Google sign-in is turned off on this server.",
  google_rate_limited: "Too many sign-in attempts. Wait 15 minutes and try again.",
};

export function loginNotice(error: string | undefined): string | null {
  return error && Object.prototype.hasOwnProperty.call(LOGIN_ERRORS, error) ? LOGIN_ERRORS[error]! : null;
}

// ------------------------------------------------------------------------------ Account screen

/** The owner's linked Google sign-in, for the Account screen. `unreadable` when the store fails. */
export async function linkedGoogleSignIn(deps: Deps): Promise<{ email: string } | null | "unreadable"> {
  try {
    const owner = await ownerTenantDeps(deps);
    const link = await new SignInLinkStore(deps.kv, owner.tenant.prefix).get();
    return link ? { email: link.email } : null;
  } catch (err) {
    console.error("[signin] link unreadable", err instanceof Error ? err.message : "unknown error");
    return "unreadable";
  }
}

/**
 * Unlink: the global entry goes first (so sign-in stops at once), then the tenant's record.
 * `failed` when the entry couldn't be checked or removed; nothing else changed then.
 */
export async function unlinkGoogleSignIn(deps: Deps): Promise<"unlinked" | "none" | "failed"> {
  try {
    const ownerId = await deps.tenants.ownerTenantId();
    const owner = await ownerTenantDeps(deps);
    if (!ownerId || owner.tenant.id !== ownerId) return "failed";
    const links = new SignInLinkStore(deps.kv, owner.tenant.prefix);
    const link = await links.get();
    if (!link) return "none";
    const released = await new SignInIdentityIndex(deps.kv).release(link.accountId, ownerId);
    if (released === "unreadable") return "failed";
    await links.clear();
    return "unlinked";
  } catch (err) {
    console.error("[signin] unlink failed", err instanceof Error ? err.message : "unknown error");
    return "failed";
  }
}
