import { google } from "googleapis";
import type { Deps } from "../deps";
import { pkcePair, randomToken, safeEqual, sha256 } from "../crypto";
import { config, optional, required } from "../env";
import { accountIdFor } from "../platform/connected-accounts";
import { globalKey } from "../platform/keys";
import { issueSession, liveSessionByHash, sessionHash, type LoadedSession } from "../platform/sessions";
import { SignInIdentityIndex, SignInLinkStore } from "../platform/signin-identities";
import { consumeSignInState, issueSignInState, SIGNIN_STATE_TTL_SECONDS, type SignInState } from "../platform/signin-states";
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
 *    an owner session (the same v2 session OWNER_SECRET gives). Any other Google account is
 *    `not_linked`: customer sign-up (invite codes, new tenants) is the next slice.
 *
 * Off unless `GOOGLE_SIGNIN=on` (the owner must first add the callback,
 * `${APP_URL}/auth/google/callback` or `GOOGLE_SIGNIN_REDIRECT_URI`, to the Google OAuth client).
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

export type StartResult = { ok: true; url: string; browser: string } | { ok: false; error: "disabled" | "rate_limited" | "failed" };

/**
 * Begins a flow: writes the single-use state and returns Google's URL plus the value for this
 * browser's `__Host-skq_signin` cookie (the caller sets it with `signInCookieOptions()`).
 * `link` needs the signed-in owner session that asked (callers check it first).
 */
export async function startGoogleSignIn(
  deps: Deps,
  opts: { purpose: "signin"; next: string | null; ip: string } | { purpose: "link"; session: LoadedSession; ip: string },
): Promise<StartResult> {
  if (!googleSignInEnabled()) return { ok: false, error: "disabled" };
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
    const browser = randomToken(32);
    const nonce = randomToken(32);
    const pkce = pkcePair();
    const record: SignInState = {
      purpose: opts.purpose,
      nonce,
      verifier: pkce.verifier,
      browser: sha256(browser),
      next: opts.purpose === "signin" ? shortNext(opts.next) : DASHBOARD_PREFIX,
      session,
      ended,
      tenantId,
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
 * sent and `email_verified`.
 */
export function verifySignInIdToken(idToken: string | null | undefined, clientId: string, nonce: string, nowMs: number): { sub: string; email: string } | null {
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
  return { sub: c.sub, email: c.email };
}

// ------------------------------------------------------------------------------ callback

export type SignInErrorCode = "cancelled" | "invalid" | "expired" | "failed" | "not_linked" | "taken" | "session";
export type CompleteOutcome =
  | { kind: "signed_in"; to: string; session: { value: string; expiresAt: Date } }
  | { kind: "linked" }
  | { kind: "error"; purpose: "signin" | "link" | null; code: SignInErrorCode };

const fail = (purpose: "signin" | "link" | null, code: SignInErrorCode): CompleteOutcome => ({ kind: "error", purpose, code });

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
  let purpose: "signin" | "link" | null = null;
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

    // purpose "signin": only the owner's linked account, for now.
    const entry = await index.lookup(accountId);
    if (entry === "unreadable") return fail(purpose, "failed");
    if (entry === null || !ownerId || entry.tenantId !== ownerId) return fail(purpose, "not_linked");
    const tenant = await deps.tenants.get(ownerId);
    if (!tenant || tenant.status !== "active" || tenant.role !== "owner") return fail(purpose, "failed");
    const owner = await ownerTenantDeps(deps);
    if (owner.tenant.id !== ownerId) return fail(purpose, "failed");
    const link = await new SignInLinkStore(deps.kv, owner.tenant.prefix).get();
    if (!link || link.accountId !== accountId) return fail(purpose, "not_linked");
    const secret = sessionSecretFromEnv();
    if (!secret) return fail(purpose, "failed");
    const issued = await issueSession(deps.kv, secret, { role: "owner", tenantId: ownerId, now });
    return { kind: "signed_in", to: safeNextPath(record.next), session: { value: issued.value, expiresAt: issued.session.expiresAt } };
  } catch (err) {
    console.error("[signin] callback failed", err instanceof Error ? err.message : "unknown error");
    return fail(purpose, "failed");
  }
}

/** Fixed login-page texts for `?error=google_<code>` (never echoes the query). */
const LOGIN_ERRORS: Record<string, string> = {
  google_not_linked: "That Google account isn't linked to this SideKiqq. Sign in with the owner secret, then link it on the Account screen.",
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
