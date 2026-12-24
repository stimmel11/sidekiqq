import type { NextRequest } from "next/server";
import { getDeps } from "@/lib/deps";
import { clearedSignInCookieOptions, completeGoogleSignIn, outcomeDestination, SIGNIN_COOKIE, type CompleteOutcome } from "@/lib/dashboard/google-signin";
import { bouncePage } from "@/lib/dashboard/bounce";
import { LEGACY_SESSION_COOKIE, SESSION_COOKIE, sessionCookieOptions } from "@/lib/dashboard/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Google sign-in redirect target (lib/dashboard/google-signin.ts). Consumes the state, then
 * answers with a small same-origin page that moves on to the dashboard, the Account screen or the
 * login page. A plain redirect would keep the navigation cross-site (it started at Google), and
 * the SameSite=Strict session cookie set here would not be sent with it.
 */
export async function GET(req: NextRequest): Promise<Response> {
  let outcome: CompleteOutcome;
  try {
    outcome = await completeGoogleSignIn(getDeps(), { query: req.nextUrl.searchParams, browser: req.cookies.get(SIGNIN_COOKIE)?.value });
  } catch (err) {
    console.error("[signin] callback route failed", err instanceof Error ? err.message : "unknown error");
    outcome = { kind: "error", purpose: null, code: "failed" };
  }
  const res = bouncePage(outcomeDestination(outcome));
  res.cookies.set(SIGNIN_COOKIE, "", clearedSignInCookieOptions());
  if (outcome.kind === "signed_in") {
    res.cookies.set(SESSION_COOKIE, outcome.session.value, sessionCookieOptions(outcome.session.expiresAt));
    if (req.cookies.has(LEGACY_SESSION_COOKIE)) res.cookies.delete(LEGACY_SESSION_COOKIE);
  }
  return res;
}
