/**
 * Dashboard session cookie, v2 (docs/WEBAPP.md §4.1; accounts slice A3, v2 sessions).
 *
 * Format: `v2.<sessionId>.<signature>` (signature = base64url HMAC-SHA256 over `v2.<sessionId>`,
 * keyed by SESSION_SECRET). The id is 32 random bytes, base64url (43 characters). The signature
 * is only a cheap pre-check that runs at the edge (middleware, `verifySession`): the session
 * itself is the record `g:sess:<sha256(sessionId)>` that the Node routes check
 * (`lib/platform/sessions.ts`), so a session can be revoked on its own and slides on use.
 *
 * The cookie is `__Host-skq_session` (renamed from `skq_session`). v1 cookies
 * (`v1.<exp>.<nonce>.<sig>`) are refused, so the owner signs in once more after this ships.
 * Uses Web Crypto only, so the same code runs in the edge middleware and in Node.
 */

export const SESSION_COOKIE = "__Host-skq_session";
/** The v1 cookie name; only ever deleted (sign-out and the dashboard guard clear it). */
export const LEGACY_SESSION_COOKIE = "skq_session";
/** A session ends after this long without use (sliding, docs/WEBAPP.md §4). */
export const SESSION_IDLE_SECONDS = 30 * 24 * 60 * 60;
/** And never lives longer than this from sign-in, however often it is used. */
export const SESSION_MAX_SECONDS = 90 * 24 * 60 * 60;
export const MIN_SESSION_SECRET_LENGTH = 32;
const VERSION = "v2";
const ID_RE = /^[A-Za-z0-9_-]{43}$/;

export class SessionNotConfiguredError extends Error {
  constructor() {
    super(`SESSION_SECRET must be set to at least ${MIN_SESSION_SECRET_LENGTH} characters`);
    this.name = "SessionNotConfiguredError";
  }
}

/** Returns the configured secret, or null when unset/too short (dashboard login is then disabled). */
export function sessionSecretFromEnv(env: Record<string, string | undefined> = process.env): string | null {
  const s = env.SESSION_SECRET?.trim();
  return s && s.length >= MIN_SESSION_SECRET_LENGTH ? s : null;
}

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return null;
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
    const out = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/** A fresh random session id (32 bytes, base64url). */
export function newSessionId(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** The signed cookie value for a session id. Creating the record is `issueSession`'s job. */
export async function signSessionId(secret: string, id: string): Promise<string> {
  if (secret.length < MIN_SESSION_SECRET_LENGTH) throw new SessionNotConfiguredError();
  if (!ID_RE.test(id)) throw new Error("invalid session id");
  const payload = `${VERSION}.${id}`;
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(payload)));
  return `${payload}.${b64url(sig)}`;
}

/** The session id of an untampered v2 token signed with `secret`, else null. Never throws. Says nothing about the record. */
export async function sessionIdFromToken(value: string | null | undefined, secret: string | null): Promise<string | null> {
  if (!value || !secret || value.length > 256) return null;
  const parts = value.split(".");
  if (parts.length !== 3) return null;
  const [version, id, sigRaw] = parts as [string, string, string];
  if (version !== VERSION || !ID_RE.test(id)) return null;
  const sig = fromB64url(sigRaw);
  if (!sig || sig.length !== 32) return null;
  try {
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(secret), sig, enc.encode(`${version}.${id}`));
    return ok ? id : null;
  } catch {
    return null;
  }
}

/**
 * Edge pre-check only: true for an untampered v2 token signed with `secret`. A revoked or expired
 * session still passes; Node code must use `loadSession` (lib/platform/sessions.ts).
 */
export async function verifySession(value: string | null | undefined, secret: string | null): Promise<boolean> {
  return (await sessionIdFromToken(value, secret)) !== null;
}

/**
 * A session the store accepted. `nonce` is the session id (one per sign-in, so one per browser);
 * `expiresAt` is the latest moment it could still be accepted (the absolute cap), which is what
 * per-browser state keyed by it must outlive.
 */
export interface SessionInfo {
  nonce: string;
  expiresAt: Date;
}

/**
 * Attributes that clear the session cookie. Browsers ignore a `__Host-` Set-Cookie without
 * `Secure` and `Path=/`, so a plain delete-by-name (which sends neither) would leave it in place.
 */
export function clearedSessionCookieOptions() {
  return { ...sessionCookieOptions(new Date(0)), maxAge: 0 };
}

/** Cookie attributes for the session (`__Host-`: httpOnly, Secure, SameSite=Strict, Path=/, no Domain). */
export function sessionCookieOptions(expiresAt: Date) {
  return {
    httpOnly: true,
    secure: true,
    sameSite: "strict" as const,
    path: "/",
    expires: expiresAt,
  };
}
