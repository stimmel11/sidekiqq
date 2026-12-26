import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { isOwnerSecret } from "../auth";
import { sha256 } from "../crypto";
import { getDeps, type Deps } from "../deps";
import { globalKey } from "../platform/keys";
import { LOGIN_PATH } from "./guard";
import { isOwnerSession, issueSession, loadSession, revokeAllSessions, revokeSessionId, storedSessionScope, type LoadedSession } from "../platform/sessions";
import { clearedSessionCookieOptions, LEGACY_SESSION_COOKIE, SESSION_COOKIE, SESSION_MAX_SECONDS, sessionCookieOptions, sessionIdFromToken, sessionSecretFromEnv } from "./session";
import { customerTenantDeps, ownerTenantDeps } from "../tenancy";
import { endAllWebSessions, endWebSession, sessionNotEnded } from "./web-device";

/** Node-side session helpers for dashboard server components and server actions. */

export const LOGIN_MAX_ATTEMPTS = 10;
export const LOGIN_WINDOW_SECONDS = 15 * 60;

/** A v2 session the store accepts (lib/platform/sessions.ts) that has not been signed out (docs/WEBAPP.md §4.2). */
export async function hasOwnerSession(): Promise<boolean> {
  const session = await currentSession();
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
export async function loginWithOwnerSecret(deps: Deps, candidate: string, ip: string, now: Date = deps.clock()): Promise<LoginResult> {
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
  // prefix. Best effort: a failure must never block sign-in (the session then names no tenant).
  let tenantId: string | null = null;
  try {
    tenantId = (await deps.tenants.ensureOwnerTenant()).id;
  } catch (err) {
    console.error("[dashboard] owner tenant record not created", err instanceof Error ? err.message : "unknown error");
  }
  const jar = await cookies();
  // Signing in again over a live session: end the old one (and its browser device) first. Best effort.
  const previous = jar.get(SESSION_COOKIE)?.value;
  if (previous) await endBrowserSession(deps, previous, secret);
  let issued: Awaited<ReturnType<typeof issueSession>>;
  try {
    issued = await issueSession(deps.kv, secret, { role: "owner", tenantId, now });
  } catch (err) {
    console.error("[dashboard] session not created", err instanceof Error ? err.message : "unknown error");
    return { ok: false, error: "Couldn't sign you in right now. Try again in a minute." };
  }
  jar.set(SESSION_COOKIE, issued.value, sessionCookieOptions(issued.session.expiresAt));
  if (jar.get(LEGACY_SESSION_COOKIE)) jar.delete(LEGACY_SESSION_COOKIE);
  return { ok: true };
}

/**
 * The signed-in owner session (null when the cookie is missing, forged, expired, revoked, or the data
 * store can't be read: fails closed). Reading it slides the idle expiry (lib/platform/sessions.ts).
 * A customer session (accounts A3) is null here too: every dashboard page and server action acts
 * for the owner tenant, so customers get their own readers once they route by `tenantId`.
 */
export async function currentSession(): Promise<(LoadedSession & { role: "owner" }) | null> {
  const jar = await cookies();
  const value = jar.get(SESSION_COOKIE)?.value;
  if (!value) return null;
  let deps: Deps;
  try {
    deps = getDeps();
  } catch {
    return null; // No data store: no session can be checked.
  }
  const session = await loadSession(deps.kv, value, sessionSecretFromEnv(), deps.clock());
  return isOwnerSession(session) ? session : null;
}

/**
 * Revoke the v2 session a cookie names and clean up its browser (`web` device, push
 * subscription, ended marker). Each step runs even if the other fails; errors are logged.
 */
async function endBrowserSession(deps: Deps, value: string, secret: string | null): Promise<void> {
  const id = await sessionIdFromToken(value, secret);
  if (!id) return;
  // A customer session's browser state (its `web` device, push subscription, ended marker) lives in
  // its own tenant, where withPrincipal minted it: read the record before it is revoked.
  let browserDeps: Deps = deps;
  try {
    const scope = await storedSessionScope(deps.kv, id);
    if (scope?.role === "customer") {
      const ownerId = await deps.tenants.ownerTenantId();
      const record = await deps.tenants.get(scope.tenantId);
      // Also while the tenant is `deleting`: its browser must still be signed out.
      if (record && record.role === "customer" && record.id === scope.tenantId && record.id !== ownerId) browserDeps = customerTenantDeps(deps, record);
    }
  } catch (err) {
    console.error("[dashboard] session tenant unreadable at sign-out", err instanceof Error ? err.message : "unknown error");
  }
  try {
    await revokeSessionId(deps.kv, id);
  } catch (err) {
    console.error("[dashboard] session record not revoked", err instanceof Error ? err.message : "unknown error");
  }
  try {
    // Even if the record had already gone; the markers then outlive any session.
    const now = deps.clock();
    await endWebSession(browserDeps, { nonce: id, expiresAt: new Date(now.getTime() + SESSION_MAX_SECONDS * 1000) }, { now });
  } catch (err) {
    console.error("[dashboard] web session not ended", err instanceof Error ? err.message : "unknown error");
  }
}

/**
 * Sign this browser out: revoke its v2 session record, revoke its `web` device (and push
 * subscription) and mark the session ended, then clear the cookie (with the `__Host-` attributes,
 * or the browser ignores it) and any v1 cookie. The cookie is cleared even if the data store fails.
 */
export async function logout(deps?: Deps): Promise<void> {
  const jar = await cookies();
  const value = jar.get(SESSION_COOKIE)?.value;
  if (value && deps) await endBrowserSession(deps, value, sessionSecretFromEnv());
  jar.set(SESSION_COOKIE, "", clearedSessionCookieOptions());
  if (jar.get(LEGACY_SESSION_COOKIE)) jar.delete(LEGACY_SESSION_COOKIE);
}

/**
 * "Sign out everywhere" (Account screen; docs/WEBAPP.md §4): refuse every owner session created up
 * to now (including this browser's), revoke each signed-in browser's `web` device and push
 * subscription, and clear this browser's cookie. Paired native devices (phone, watch, glasses,
 * Reachy) keep their tokens; they are revoked on the Devices screen. False only when the sessions
 * couldn't be ended (the store refused the cutoff); then nothing changed and the cookie stays.
 * `partial` when every session is signed out but some browser device couldn't be revoked (it may
 * still get alerts until it is revoked on the Devices screen).
 */
export async function signOutEverywhere(deps: Deps): Promise<SignOutEverywhereResult> {
  const now = deps.clock();
  try {
    await revokeAllSessions(deps.kv, { role: "owner" }, now);
  } catch (err) {
    console.error("[dashboard] sign out everywhere failed", err instanceof Error ? err.message : "unknown error");
    return "failed";
  }
  // Browser devices live where withPrincipal mints them (the owner tenant's deps); also sweep the
  // legacy scope's prefix if it differs. Best effort: the cutoff already refuses every old cookie.
  // (ownerTenantDeps falls back to `deps` when the owner record can't be read.)
  let failed = 0;
  const scopes: Deps[] = [];
  try {
    scopes.push(await ownerTenantDeps(deps));
  } catch (err) {
    failed++;
    console.error("[dashboard] owner tenant unreadable during sign out everywhere", err instanceof Error ? err.message : "unknown error");
  }
  if (!scopes.some((d) => d.tenant.prefix === deps.tenant.prefix)) scopes.push(deps);
  for (const scope of scopes) failed += (await endAllWebSessions(scope, { now })).failed;
  const jar = await cookies();
  jar.set(SESSION_COOKIE, "", clearedSessionCookieOptions());
  if (jar.get(LEGACY_SESSION_COOKIE)) jar.delete(LEGACY_SESSION_COOKIE);
  return failed > 0 ? "partial" : "done";
}

export type SignOutEverywhereResult = "done" | "partial" | "failed";
