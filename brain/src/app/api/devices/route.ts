import { withOwner } from "@/lib/auth";
import { listDevices } from "@/lib/devices";
import { json } from "@/lib/http";
import { ownerTenantDeps } from "@/lib/tenancy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Owner secret only: the owner's live devices, newest activity first. No tokens, hashes or push endpoints. */
export const GET = withOwner(async (_req, { deps }) => json({ items: await listDevices(await ownerTenantDeps(deps)) }));
