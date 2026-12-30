import type { NextRequest } from "next/server";
import { getDeps, type Deps } from "./deps";
import { optional, required } from "./env";
import { safeEqual } from "./crypto";
import { bearerToken, errorResponse, HttpError } from "./http";
import type { DeviceRecord } from "./models";
import { SESSION_COOKIE, sessionSecretFromEnv } from "./dashboard/session";
import { isOwnerSession, loadSession, sessionScope } from "./platform/sessions";
import { isSessionEnded, SessionEndedError, sessionNotEnded, sessionWebDevice } from "./dashboard/web-device";
import { ownerTenantDeps, resolveDeviceToken, sessionTenantDeps, type ResolvedDevice } from "./tenancy";

/**
 * Auth middleware for route handlers. Next's edge `middleware.ts` only checks that a
 * bearer header is present; the real verification (hash lookup in Redis, revocation)
 * happens here in the Node runtime.
 */

/**
 * Device-token auth that also resolves the token's tenant (accounts A2-i, see lib/tenancy.ts).
 * `base` is the platform plus the owner's legacy scope; the returned deps are the tenant's own.
 */
export async function resolveDevice(req: Request, base: Deps = getDeps()): Promise<ResolvedDevice> {
  const token = bearerToken(req);
  if (!token) throw new HttpError(401, "Missing bearer token", "unauthorized");
  if (token.length > 512) throw new HttpError(401, "Invalid token", "unauthorized");
  const resolved = await resolveDeviceToken(base, token);
  if (!resolved) throw new HttpError(401, "Invalid or revoked device token", "unauthorized");
  resolved.deps.repos.devices.touch(resolved.device.id).catch(() => undefined);
  return resolved;
}

export async function authenticateDevice(req: Request, deps: Deps = getDeps()): Promise<DeviceRecord> {
  return (await resolveDevice(req, deps)).device;
}

export function isOwnerSecret(candidate: string | null | undefined): boolean {
  if (!candidate) return false;
  const secret = required("OWNER_SECRET");
  if (secret.length < 16) throw new Error("OWNER_SECRET must be at least 16 characters");
  return safeEqual(candidate, secret);
}

/** Owner-only endpoints: `Authorization: Bearer <OWNER_SECRET>` or `X-Owner-Secret`. */
export function requireOwner(req: Request): void {
  const candidate = req.headers.get("x-owner-secret") ?? bearerToken(req);
  if (!isOwnerSecret(candidate)) throw new HttpError(401, "Owner authentication required", "unauthorized");
}

function cookieValue(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/**
 * Owner endpoints that the dashboard also calls (docs/CONNECTORS.md §9): the owner secret header,
 * or a valid dashboard session cookie. A paired device token is never enough. If any header
 * credential is sent it must be the owner secret (a device token plus a cookie is refused). For
 * cookie auth on writes, a cross-site `Origin`/`Sec-Fetch-Site` is refused on top of SameSite=Strict.
 */
export async function requireOwnerOrSession(req: Request, env: Record<string, string | undefined> = process.env): Promise<"secret" | "session"> {
  const header = req.headers.get("x-owner-secret") ?? bearerToken(req);
  if (header !== null) {
    if (!isOwnerSecret(header)) throw new HttpError(401, "Owner authentication required", "unauthorized");
    return "secret";
  }
  let session = null;
  try {
    const deps = getDeps();
    session = await loadSession(deps.kv, cookieValue(req, SESSION_COOKIE), sessionSecretFromEnv(env), deps.clock());
  } catch {
    session = null; // No data store: no session can be checked.
  }
  // Owner routes: a customer session (accounts A3) is never enough.
  if (!isOwnerSession(session) || !(await sessionNotEnded(getDeps, session))) {
    throw new HttpError(401, "Owner authentication required", "unauthorized");
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    const site = req.headers.get("sec-fetch-site");
    const origin = req.headers.get("origin");
    if ((site && site !== "same-origin") || (origin && origin !== new URL(req.url).origin && origin !== appOrigin())) {
      throw new HttpError(403, "Cross-site request refused", "cross_site");
    }
  }
  return "session";
}

/**
 * Owner-or-session routes that act for a tenant (accounts A3, docs/WEBAPP.md §3.3): the owner
 * secret, or a signed-in dashboard session, and the deps of the tenant that credential belongs to.
 * The tenant comes only from the credential, never from a header, body or query. Session callers
 * also pass the fail-closed same-origin check (`requireSameOrigin`) on writes, before the session
 * is looked at (also on a GET, harmlessly: the route only takes POST). A device token is never enough (it is not the owner secret: 401).
 * The owner secret and an owner session resolve to the owner tenant; a customer session resolves to
 * its own tenant through `sessionTenantDeps` (record readable, `role: "customer"`, `active`, not
 * the owner tenant), else 401. A session signed out on this browser is refused either way.
 */
export async function requireOwnerOrSessionTenant(
  req: Request,
  base: Deps = getDeps(),
  env: Record<string, string | undefined> = process.env,
): Promise<{ via: "secret" | "session"; deps: Deps }> {
  const header = req.headers.get("x-owner-secret") ?? bearerToken(req);
  if (header !== null) {
    if (!isOwnerSecret(header)) throw new HttpError(401, "Owner authentication required", "unauthorized");
    return { via: "secret", deps: await ownerTenantDeps(base) };
  }
  const value = cookieValue(req, SESSION_COOKIE);
  // Any other `Authorization` (not a bearer) never falls back to the cookie.
  if (req.headers.has("authorization") || !value) throw new HttpError(401, "Sign-in required", "unauthorized");
  requireSameOrigin(req);
  const session = await loadSession(base.kv, value, sessionSecretFromEnv(env), base.clock());
  if (!session) throw new HttpError(401, "Sign-in required", "unauthorized");
  const deps = await sessionTenantDeps(base, session);
  if (!deps || (await isSessionEnded(deps, session))) throw new HttpError(401, "Sign-in required", "unauthorized");
  return { via: "session", deps };
}

/**
 * Fail-closed CSRF check for session-authenticated device routes (docs/WEBAPP.md §4): on every
 * non-GET the browser must say the request is same-origin. A cross-site `Sec-Fetch-Site` or
 * `Origin` is refused, and so is a request that carries neither header (unlike
 * requireOwnerOrSession, which lets that through). Every browser that can hold the
 * SameSite=Strict session cookie sends at least one of them on a POST.
 */
export function requireSameOrigin(req: Request): void {
  if (req.method === "GET" || req.method === "HEAD") return;
  const site = req.headers.get("sec-fetch-site");
  const origin = req.headers.get("origin");
  if (site === null && origin === null) throw new HttpError(403, "Same-origin request required", "cross_site");
  if (site !== null && site !== "same-origin") throw new HttpError(403, "Cross-site request refused", "cross_site");
  if (origin !== null && origin !== new URL(req.url).origin && origin !== appOrigin()) throw new HttpError(403, "Cross-site request refused", "cross_site");
}

/** An explicitly set APP_URL's origin, for deployments where `req.url` carries an internal host (behind a proxy). */
function appOrigin(): string | null {
  const raw = optional("APP_URL");
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

/**
 * Who is calling a device route: a paired device's token, or a signed-in web session (owner or customer), plus
 * the deps of the tenant it belongs to (accounts A2-i). Handlers must use these deps, never getDeps().
 */
export type Principal = { via: "device" | "session"; device: DeviceRecord; deps: Deps };

/**
 * `withPrincipal` auth (docs/WEBAPP.md §4.2). An `Authorization` header means a device token and
 * nothing else (a cookie next to it is ignored; the owner secret is not a device token). With no
 * `Authorization` header, a valid session cookie plus the fail-closed same-origin check yields that
 * browser's own `web` device in the session's tenant: the owner tenant for an owner session, the
 * customer's own tenant for a customer session (accounts A3, `sessionTenantDeps`). Session callers get extra checks in the routes that need them
 * (the approve route requires the confirmation fingerprint).
 */
export async function authenticatePrincipal(
  req: Request,
  deps: Deps = getDeps(),
  opts: { env?: Record<string, string | undefined>; key?: Buffer } = {},
): Promise<Principal> {
  if (req.headers.has("authorization")) {
    const resolved = await resolveDevice(req, deps);
    return { via: "device", ...resolved };
  }
  const value = cookieValue(req, SESSION_COOKIE);
  if (!value) throw new HttpError(401, "A device token or a signed-in session is required", "unauthorized");
  requireSameOrigin(req);
  const session = await loadSession(deps.kv, value, sessionSecretFromEnv(opts.env ?? process.env), deps.clock());
  if (!session) throw new HttpError(401, "A device token or a signed-in session is required", "unauthorized");
  // The session's own tenant (accounts A3): the owner tenant for an owner session; for a customer
  // session the tenant its record names, only if that tenant is an active customer (never the owner).
  const tenant = await sessionTenantDeps(deps, session);
  if (!tenant) throw new HttpError(401, "A device token or a signed-in session is required", "unauthorized");
  let device: DeviceRecord;
  try {
    // This browser's own `web` device (one per sign-in, docs/WEBAPP.md §4.2), in the session's tenant.
    device = await sessionWebDevice(tenant, session, req.headers.get("user-agent"), { key: opts.key, scope: sessionScope(session) });
  } catch (err) {
    if (err instanceof SessionEndedError) throw new HttpError(401, "This session was signed out. Sign in again.", "unauthorized");
    throw err;
  }
  tenant.repos.devices.touch(device.id).catch(() => undefined);
  return { via: "session", device, deps: tenant };
}

/** Vercel Cron sends `Authorization: Bearer $CRON_SECRET`; `X-Cron-Secret` is accepted for manual runs. */
export function requireCron(req: Request): void {
  const secret = optional("CRON_SECRET");
  if (!secret) throw new HttpError(503, "CRON_SECRET is not configured", "not_configured");
  const candidate = req.headers.get("x-cron-secret") ?? bearerToken(req);
  if (!candidate || !safeEqual(candidate, secret)) throw new HttpError(401, "Invalid cron secret", "unauthorized");
}

type RouteCtx<P> = { params: Promise<P> };

/**
 * Wrap a route handler with device auth + uniform error handling.
 * `export const POST = withDevice(async (req, { device, deps, params }) => ...)`
 */
export function withDevice<P = Record<string, never>>(
  handler: (req: NextRequest, ctx: { device: DeviceRecord; deps: Deps; params: P }) => Promise<Response>,
) {
  return async (req: NextRequest, ctx: RouteCtx<P>): Promise<Response> => {
    try {
      const { device, deps } = await resolveDevice(req, getDeps());
      const params = ctx?.params ? await ctx.params : ({} as P);
      return await handler(req, { device, deps, params });
    } catch (err) {
      return errorResponse(err);
    }
  };
}

/**
 * Like withDevice, but also accepts a signed-in web session (see authenticatePrincipal).
 * `principal.via` tells the handler which one; `device` is the device token's record or that
 * browser's `web` device, in the caller's own tenant. Only routes listed in middleware's `PRINCIPAL_ROUTES` receive cookies.
 */
export function withPrincipal<P = Record<string, never>>(
  handler: (req: NextRequest, ctx: { device: DeviceRecord; principal: Principal; deps: Deps; params: P }) => Promise<Response>,
) {
  return async (req: NextRequest, ctx: RouteCtx<P>): Promise<Response> => {
    try {
      const principal = await authenticatePrincipal(req, getDeps());
      const params = ctx?.params ? await ctx.params : ({} as P);
      return await handler(req, { device: principal.device, principal, deps: principal.deps, params });
    } catch (err) {
      return errorResponse(err);
    }
  };
}

/** Owner secret header or dashboard session (see requireOwnerOrSession), with uniform errors. `no-store` on every reply. */
export function withOwnerOrSession<P = Record<string, never>>(handler: (req: NextRequest, ctx: { deps: Deps; params: P }) => Promise<Response>) {
  return async (req: NextRequest, ctx: RouteCtx<P>): Promise<Response> => {
    let res: Response;
    try {
      await requireOwnerOrSession(req);
      const params = ctx?.params ? await ctx.params : ({} as P);
      res = await handler(req, { deps: getDeps(), params });
    } catch (err) {
      res = errorResponse(err);
    }
    res.headers.set("Cache-Control", "no-store");
    return res;
  };
}

/**
 * Same as withDevice but for owner-secret endpoints. The context is required (as in withDevice):
 * `next build` rejects an optional second argument on route exports.
 */
export function withOwner<P = Record<string, never>>(handler: (req: NextRequest, ctx: { deps: Deps; params: P }) => Promise<Response>) {
  return async (req: NextRequest, ctx: RouteCtx<P>): Promise<Response> => {
    try {
      requireOwner(req);
      const params = ctx?.params ? await ctx.params : ({} as P);
      return await handler(req, { deps: getDeps(), params });
    } catch (err) {
      return errorResponse(err);
    }
  };
}
