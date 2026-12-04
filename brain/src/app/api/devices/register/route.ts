import { withPrincipal } from "@/lib/auth";
import { HttpError, json, parseJson } from "@/lib/http";
import { RegisterDeviceSchema } from "@/lib/models";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Attach/refresh the calling device's push target. A paired device token, or the signed-in
 * dashboard session as that browser's own `web` device (withPrincipal: session cookie plus the
 * fail-closed same-origin check; docs/WEBAPP.md §5).
 *  - `transport: "fcm"` (the default; native apps send `{ fcmToken, device }`): any device except
 *    `web`. Browsers never get FCM, so silent command nudges can't reach them.
 *  - `transport: "webpush"`: `web` devices only. The endpoint must be on the browser push-service
 *    allowlist (checked by the schema; 400 otherwise). It replaces this device's previous
 *    subscription and is taken off any other device that held it. With `replaces` (sent only by
 *    the service worker when the browser rotates a subscription), it is stored only if this device
 *    still holds that old endpoint or the push service just reported it gone; 409 `not_subscribed`
 *    otherwise, nothing stored.
 *
 * Nothing here sends a message; a push target only receives alerts.
 */
export const POST = withPrincipal(async (req, { deps, device }) => {
  const body = await parseJson(req, RegisterDeviceSchema);
  if (body.transport === "webpush") {
    if (device.kind !== "web") throw new HttpError(400, "Web Push is only for browsers", "transport_not_allowed");
    if (!deps.webPush().enabled) throw new HttpError(503, "Web Push is not configured on this brain", "webpush_disabled");
    if (body.replaces !== undefined) {
      // The service worker's pushsubscriptionchange: only a browser that already had alerts on.
      const replaced = await deps.webPushSubs.replace(device.id, body.replaces, body.subscription);
      if (!replaced) throw new HttpError(409, "Alerts aren't on for this browser", "not_subscribed");
      return json({ ok: true as const });
    }
    await deps.webPushSubs.set(device.id, body.subscription);
    return json({ ok: true as const });
  }
  if (device.kind === "web") throw new HttpError(400, "Browsers register with transport \"webpush\"", "transport_not_allowed");
  const updated = await deps.repos.devices.setFcmToken(device.id, body.fcmToken, body.device);
  if (!updated) throw new HttpError(404, "Device not found", "not_found");
  return json({ ok: true as const });
});

/**
 * Turn alerts off for the calling browser: forget its Web Push subscription (`web` devices only;
 * native apps keep refreshing their FCM token with POST). Idempotent: `{ ok: true }` whether or not
 * a subscription was stored. Works when VAPID is not configured, so a browser can always turn off.
 */
export const DELETE = withPrincipal(async (_req, { deps, device }) => {
  if (device.kind !== "web") throw new HttpError(400, "Only browsers turn alerts off here", "transport_not_allowed");
  await deps.webPushSubs.clear(device.id);
  return json({ ok: true as const });
});
