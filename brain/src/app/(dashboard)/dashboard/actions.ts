"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getDeps } from "@/lib/deps";
import { config } from "@/lib/env";
import { logout, requireOwnerSession } from "@/lib/dashboard/owner";
import { disconnect, setCapability, startConnect } from "@/lib/connectors/manage";
import { HttpError } from "@/lib/http";
import { issueOwnerPairCode } from "@/lib/pairing";
import { ownerTenantDeps } from "@/lib/tenancy";
import { saveProfileForm } from "@/lib/dashboard/account";
import type { ConfirmState } from "@/components/ui/ConfirmDialog";

/**
 * Dashboard server actions. Each one re-checks the owner session (middleware already did).
 * Drafts (approve / discard), commitments (complete) and Talk (transcribe / ask / speak) are not
 * here: the browser posts those to the API routes as the session (lib/dashboard/browser-api.ts,
 * lib/talk/client.ts, docs/WEBAPP.md §4.2).
 */

function str(form: FormData, name: string): string | null {
  const v = form.get(name);
  return typeof v === "string" ? v : null;
}

export type PairCodeState = { code?: string; expiresAt?: string; ttlSeconds?: number; label?: string; error?: string } | undefined;

/** Same call as POST /api/devices/pair-code; the session replaces the owner-secret header. */
export async function createPairCodeAction(_prev: PairCodeState, form: FormData): Promise<PairCodeState> {
  await requireOwnerSession();
  const raw = str(form, "label")?.trim() ?? "";
  const label = raw.slice(0, 64) || undefined;
  try {
    const ttl = config.pairCodeTtlSeconds();
    const { code, expiresAt } = await issueOwnerPairCode(getDeps(), ttl, label);
    return { code, expiresAt, ttlSeconds: ttl, ...(label ? { label } : {}) };
  } catch (err) {
    console.error("[dashboard] pair code failed", err);
    return { error: "Couldn't create a pairing code. Check the Redis connection and try again." };
  }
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
 * Only an outcome code goes in the redirect.
 */
export async function saveProfileAction(form: FormData): Promise<void> {
  await requireOwnerSession();
  const fields = { name: str(form, "name"), timezone: str(form, "timezone") };
  // The owner tenant's deps, the same profile the ask route and the scan read (the prefix can move off legacy, §3.2).
  const outcome = await ownerTenantDeps(getDeps()).then(
    (deps) => saveProfileForm(deps.profile, fields),
    (err) => {
      console.error("[account] owner tenant unreadable", (err as Error)?.message);
      return "save" as const;
    },
  );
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
