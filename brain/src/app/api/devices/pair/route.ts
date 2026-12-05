import { z } from "zod";
import { errorResponse, HttpError, json, parseJson, clientIp } from "@/lib/http";
import { getDeps } from "@/lib/deps";
import { recordPairAttempt, redeemPairCode } from "@/lib/pairing";
import { PairableDeviceKindSchema } from "@/lib/models";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  code: z.string().trim().regex(/^\d{6}$/, "code must be 6 digits"),
  // `web` devices belong to a browser session and are never paired with a code.
  device: PairableDeviceKindSchema,
  name: z.string().trim().min(1).max(64).optional(),
});

const MAX_ATTEMPTS_PER_WINDOW = 10;

/**
 * Unauthenticated by design (this is how a device obtains its token).
 * Exchanges a one-time pairing code for a long-lived device bearer token.
 * Codes are single-use (atomic GETDEL), name the tenant the device joins, and attempts are
 * rate-limited per IP (`g:rl:pair`).
 */
export async function POST(req: Request): Promise<Response> {
  try {
    const deps = getDeps();
    const attempts = await recordPairAttempt(deps, clientIp(req));
    if (attempts > MAX_ATTEMPTS_PER_WINDOW) throw new HttpError(429, "Too many pairing attempts; try again later", "rate_limited");

    const body = await parseJson(req, Body);
    // The code names its tenant (`g:pair`, A2-ii); owner codes from before A2-ii still redeem from
    // the legacy owner prefix. The tenant's devices repo also writes the global token index.
    const redeemed = await redeemPairCode(deps, body.code);
    if (!redeemed) throw new HttpError(401, "Invalid or expired pairing code", "invalid_code");

    const { device, token } = await redeemed.deps.repos.devices.create(body.device, body.name ?? redeemed.label ?? undefined);
    return json({ token, deviceId: device.id, device: device.kind });
  } catch (err) {
    return errorResponse(err);
  }
}
