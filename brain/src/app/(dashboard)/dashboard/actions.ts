"use server";

import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { getDeps } from "@/lib/deps";
import { currentSession, logout, requireDashboardPrincipal, requireOwnerSession, signOutEverywhere, signOutEverywhereCustomer } from "@/lib/dashboard/owner";
import { SIGNIN_COOKIE, signInCookieOptions, startGoogleSignIn, unlinkGoogleSignIn } from "@/lib/dashboard/google-signin";
import { disconnect, setCapability, startConnect } from "@/lib/connectors/manage";
import { HttpError } from "@/lib/http";
import { ownerTenantDeps } from "@/lib/tenancy";
import { saveProfileForm } from "@/lib/dashboard/account";
import type { ConfirmState } from "@/components/ui/ConfirmDialog";

/**
 * Dashboard server actions. Each one re-checks the session (middleware already did): the owner
 * session, except the Account screen's profile and sign-out-everywhere actions, which also take a
 * customer session and act in that customer's own tenant (accounts A3).
 * Drafts (approve / discard), commitments (complete), Talk (transcribe / ask / speak) and pairing
 * codes are not here: the browser posts those to the API routes as the session (lib/dashboard/browser-api.ts,
 * lib/talk/client.ts, docs/WEBAPP.md §4.2).
 */

function str(form: FormData, name: string): string | null {
  const v = form.get(name);
  return typeof v === "string" ? v : null;
}

// ------------------------------------------------------------------------- alert privacy

const DEVICES = "/dashboard/devices";

/**
 * "Alerts hide content" (docs/WEBAPP.md §5): account-wide, for browser notifications. `on=1` hides,
 * `on=0` shows; anything else is refused. Only an outcome code goes in the redirect.
 */
export async function setAlertsHideContentAction(form: FormData): Promise<void> {
  await requireOwnerSession();
  const on = str(form, "on");
  let to = `${DEVICES}?done=${on === "1" ? "alerts_hidden" : "alerts_shown"}`;
  try {
    if (on !== "1" && on !== "0") throw new HttpError(400, "bad value", "bad_value");
    await getDeps().alertSettings.setHideContent(on === "1");
  } catch (err) {
    if (!(err instanceof HttpError)) console.error("[dashboard] alert setting change failed", err);
    to = `${DEVICES}?error=alerts_save`;
  }
  revalidatePath(DEVICES);
  redirect(to);
}

// ------------------------------------------------------------------------- account

const ACCOUNT = "/dashboard/account";

/**
 * Account screen: saves the signed-in tenant's name and time zone (lib/dashboard/account.ts).
 * Owner or customer session (accounts A3): the owner's goes to the owner tenant (the same profile
 * the ask route and the scan read; the prefix can move off legacy, §3.2), a customer's to its own
 * tenant only. Only an outcome code goes in the redirect.
 */
export async function saveProfileAction(form: FormData): Promise<void> {
  const principal = await requireDashboardPrincipal();
  const fields = { name: str(form, "name"), timezone: str(form, "timezone") };
  const outcome = await saveProfileForm(principal.deps.profile, fields);
  revalidatePath(ACCOUNT);
  redirect(outcome === "saved" || outcome === "unchanged" ? `${ACCOUNT}?done=${outcome}` : `${ACCOUNT}?error=${outcome}`);
}

// ------------------------------------------------------------------------- connections

const CONNECTIONS = "/dashboard/connections";

function connectorIdFrom(form: FormData): string {
  const id = form.get("connectorId");
  return typeof id === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(id) ? id : "";
}

function errorCode(err: unknown): string {
  if (err instanceof HttpError) return err.code === "not_connected" ? "not_connected" : err.status === 404 || err.status === 400 ? "unknown" : "save";
  return "save";
}

/** Starts the provider sign-in (same flow as POST /api/connections/:id/connect, the session replaces the ticket). */
export async function connectConnectorAction(form: FormData): Promise<void> {
  await requireOwnerSession();
  const id = connectorIdFrom(form);
  let url: string | null = null;
  try {
    // Owner tenant deps, so the OAuth state gets its global `g:oauth` entry (lib/connecting.ts).
    if (id) url = await startConnect(await ownerTenantDeps(getDeps()), id);
  } catch (err) {
    console.error("[dashboard] connect failed", err);
  }
  redirect(url ?? `${CONNECTIONS}?error=connect`);
}

/** Turns one capability on or off. Only the connector's own capabilities are accepted; tiers never change. */
export async function setCapabilityAction(form: FormData): Promise<void> {
  await requireOwnerSession();
  const id = connectorIdFrom(form);
  const cap = str(form, "capability") ?? "";
  const on = str(form, "on") === "1";
  let to = `${CONNECTIONS}?done=saved`;
  try {
    if (!id) throw new HttpError(404, "unknown connector", "unknown_connector");
    await setCapability(getDeps(), id, cap, on);
  } catch (err) {
    if (!(err instanceof HttpError)) console.error("[dashboard] capability change failed", err);
    to = `${CONNECTIONS}?error=${errorCode(err)}`;
  }
  revalidatePath(CONNECTIONS);
  redirect(to);
}

/** Disconnect, from the confirmation dialog only (`confirm=disconnect`). */
export async function disconnectConnectorAction(_prev: ConfirmState, form: FormData): Promise<ConfirmState> {
  await requireOwnerSession();
  const id = connectorIdFrom(form);
  if (!id) return { error: "Missing connector." };
  if (str(form, "confirm") !== "disconnect") return { error: "Confirm the disconnect in the dialog." };
  let revoked = false;
  try {
    revoked = (await disconnect(getDeps(), id)).revoked;
  } catch (err) {
    console.error("[dashboard] disconnect failed", err);
    return { error: "Couldn't disconnect. Reload and try again." };
  }
  revalidatePath("/dashboard", "layout");
  redirect(`${CONNECTIONS}?done=${revoked ? "disconnected" : "disconnected_local"}`);
}

export async function logoutAction(): Promise<void> {
  let deps: ReturnType<typeof getDeps> | undefined;
  try {
    deps = getDeps();
  } catch {
    deps = undefined; // Data store not configured: still clear the cookie.
  }
  await logout(deps);
  redirect("/login");
}

/**
 * Account screen "Sign out everywhere": every signed-in browser of this account (this one included)
 * is signed out and its `web` device revoked; paired native devices keep working. Only an outcome code goes in
 * the redirect.
 */
export async function signOutEverywhereAction(): Promise<void> {
  // Owner: every owner session. Customer (accounts A3): only that customer tenant's sessions.
  const principal = await requireDashboardPrincipal();
  let result: Awaited<ReturnType<typeof signOutEverywhere>> = "failed";
  try {
    result = principal.session.role === "owner" ? await signOutEverywhere(getDeps()) : await signOutEverywhereCustomer(getDeps(), principal);
  } catch (err) {
    console.error("[dashboard] sign out everywhere failed", err instanceof Error ? err.message : "unknown error");
  }
  // "partial" (a browser device left unrevoked, logged) still signed this browser out.
  redirect(result === "failed" ? "/dashboard/account?error=signout" : "/login");
}

// ------------------------------------------------------------------------- Google sign-in

/**
 * Account screen "Link Google account" (lib/dashboard/google-signin.ts): starts a `link` flow for
 * this signed-in owner session and sends the browser to Google. Only outcome codes come back.
 */
export async function linkGoogleSignInAction(): Promise<void> {
  await requireOwnerSession();
  const session = await currentSession();
  if (!session) redirect("/login");
  const h = await headers();
  const ip = h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip") || "unknown";
  let result: Awaited<ReturnType<typeof startGoogleSignIn>>;
  try {
    result = await startGoogleSignIn(getDeps(), { purpose: "link", session, ip });
  } catch (err) {
    console.error("[dashboard] google link start failed", err instanceof Error ? err.message : "unknown error");
    result = { ok: false, error: "failed" };
  }
  if (!result.ok) redirect(`${ACCOUNT}?error=google_${result.error}`);
  (await cookies()).set(SIGNIN_COOKIE, result.browser, signInCookieOptions());
  redirect(result.url);
}

/** Account screen "Remove Google sign-in". Signed-in browsers stay signed in. */
export async function unlinkGoogleSignInAction(): Promise<void> {
  await requireOwnerSession();
  let result: Awaited<ReturnType<typeof unlinkGoogleSignIn>> = "failed";
  try {
    result = await unlinkGoogleSignIn(getDeps());
  } catch (err) {
    console.error("[dashboard] google unlink failed", err instanceof Error ? err.message : "unknown error");
  }
  revalidatePath(ACCOUNT);
  redirect(result === "failed" ? `${ACCOUNT}?error=google_unlink` : `${ACCOUNT}?done=${result === "none" ? "google_unlinked_none" : "google_unlinked"}`);
}
