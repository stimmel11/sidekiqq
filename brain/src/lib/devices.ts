import { endDeviceSession } from "./dashboard/web-device";
import type { Deps } from "./deps";
import { HttpError } from "./http";
import type { DeviceSummary, RevokeDeviceResponse } from "./models";

/**
 * Listing and revoking devices (owner only; `GET /api/devices`, `POST /api/devices/:id/revoke`).
 * `deps` must be the tenant's own deps (`ownerTenantDeps`), so the global `g:devtok` entry goes too.
 */

/** Live devices, most recently seen first. Never includes a token, token hash or push endpoint. */
export async function listDevices(deps: Deps): Promise<DeviceSummary[]> {
  const live = (await deps.repos.devices.list()).filter((d) => !d.revoked);
  const items = await Promise.all(
    live.map(async (d): Promise<DeviceSummary> => {
      const alerts = d.kind === "web" ? (await deps.webPushSubs.get(d.id).catch(() => null)) !== null : Boolean(d.fcmToken);
      return {
        id: d.id,
        kind: d.kind,
        ...(d.name ? { name: d.name } : {}),
        createdAt: d.createdAt,
        ...(d.lastSeenAt ? { lastSeenAt: d.lastSeenAt } : {}),
        alerts,
      };
    }),
  );
  return items.sort((a, b) => Date.parse(b.lastSeenAt ?? b.createdAt) - Date.parse(a.lastSeenAt ?? a.createdAt));
}

/**
 * Cut a lost device off: its token stops working, it gets no more alerts or nudges, and its Web
 * Push subscription is deleted. For a browser (`web`) the dashboard sign-in behind it is ended too;
 * revoking only the device would leave that cookie able to open the dashboard pages and actions.
 *
 * Safe to repeat, so a call that failed half-way can be retried. Throws 404 for an unknown id.
 */
export async function revokeDevice(deps: Deps, id: string): Promise<RevokeDeviceResponse> {
  const device = await deps.repos.devices.get(id);
  if (!device) throw new HttpError(404, "no such device", "not_found");

  // The session first: if anything after this fails, the browser is already signed out.
  const sessionEnded = device.kind === "web" ? await endDeviceSession(deps, device) : undefined;
  await deps.repos.devices.revoke(id);
  await deps.webPushSubs.clear(id);
  if (sessionEnded === undefined) return { ok: true };
  if (!sessionEnded) console.warn(`[devices] revoked browser ${id}, but its dashboard session was not on record`);
  return { ok: true, sessionEnded };
}
