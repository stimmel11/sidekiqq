import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { isOwnerSecret } from "../auth";
import { sha256 } from "../crypto";
import { getDeps, type Deps } from "../deps";
import { globalKey } from "../platform/keys";
import { LOGIN_PATH } from "./guard";
import { readSession, SESSION_COOKIE, sessionCookieOptions, sessionSecretFromEnv, signSession, type SessionInfo } from "./session";
import { endWebSession, sessionNotEnded } from "./web-device";

/** Node-side session helpers for dashboard server components and server actions. */

export const LOGIN_MAX_ATTEMPTS = 10;
export const LOGIN_WINDOW_SECONDS = 15 * 60;

/** A valid, unexpired session cookie that has not been signed out (docs/WEBAPP.md §4.2). */
export async function hasOwnerSession(): Promise<boolean> {
  const jar = await cookies();
  const session = await readSession(jar.get(SESSION_COOKIE)?.value, sessionSecretFromEnv());
  return session !== null && (await sessionNotEnded(getDeps, session));
}

/** Use at the top of every dashboard page and server action (middleware already checked; this is defense in depth). */
export async function requireOwnerSession(): Promise<void> {
  if (!(await hasOwnerSession())) redirect(LOGIN_PATH);
}

export type LoginResult = { ok: true } | { ok: false; error: string };

/**
 * Check the owner secret and, on success, set the signed session cookie.
 * Attempts are limited per IP (hashed) so the login form cannot be used to brute-force OWNER_SECRET.
 */
export async function loginWithOwnerSecret(deps: Deps, candidate: string, ip: string, now = new Date()): Promise<LoginResult> {
  const secret = sessionSecretFromEnv();
  if (!secret) return { ok: false, error: "Sign-in is turned off: set SESSION_SECRET (32+ characters) on the server." };
  const attempts = await deps.kv.incrWithTtl(globalKey("rl", "login", sha256(ip)), LOGIN_WINDOW_SECONDS);
  if (attempts > LOGIN_MAX_ATTEMPTS) return { ok: false, error: "Too many attempts. Wait 15 minutes and try again." };
  let valid = false;
  try {
    valid = candidate.length > 0 && candidate.length <= 512 && isOwnerSecret(candidate);
  } catch {
    return { ok: false, error: "Sign-in is turned off: OWNER_SECRET is not configured on the server." };
  }
  if (!valid) return { ok: false, error: "That owner secret didn't match." };
  // Accounts A1 (docs/WEBAPP.md §3.2): make sure the owner tenant record exists on the legacy
  // prefix. Best effort: nothing reads it yet, so a failure must never block sign-in.
  try {
    await deps.tenants.ensureOwnerTenant();
  } catch (err) {
    console.error("[dashboard] owner tenant record not created", err instanceof Error ? err.message : "unknown error");
  }
  const token = await signSession(secret, now);
  const jar = await cookies();
  jar.set(SESSION_COOKIE, token.value, sessionCookieOptions(token.expiresAt));
  return { ok: true };
}

/** The signed-in session's nonce and expiry (null when there is no valid session). */
export async function currentSession(): Promise<SessionInfo | null> {
  const jar = await cookies();
  return readSession(jar.get(SESSION_COOKIE)?.value, sessionSecretFromEnv());
}

/**
 * Sign this browser out: revoke its `web` device (and push subscription) and mark the session
 * ended so the old cookie no longer works on the API routes, then clear the cookie. The cookie is
 * cleared even if the data store fails.
 */
export async function logout(deps?: Deps): Promise<void> {
  const jar = await cookies();
  const session = await readSession(jar.get(SESSION_COOKIE)?.value, sessionSecretFromEnv());
  if (session && deps) {
    try {
      await endWebSession(deps, session);
    } catch (err) {
      console.error("[dashboard] web session not ended", err instanceof Error ? err.message : "unknown error");
    }
  }
  jar.delete(SESSION_COOKIE);
}
