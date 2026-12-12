import { withOwner } from "@/lib/auth";
import { revokeDevice } from "@/lib/devices";
import { HttpError, json } from "@/lib/http";
import { ownerTenantDeps } from "@/lib/tenancy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Owner secret only (a device can never revoke a device): cut off a lost device for good. To use it
 * again, pair it again or, for a browser, sign in again. Idempotent.
 */
export const POST = withOwner<{ id: string }>(async (_req, { deps, params }) => {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(params.id)) throw new HttpError(404, "no such device", "not_found");
  return json(await revokeDevice(await ownerTenantDeps(deps), params.id));
});
