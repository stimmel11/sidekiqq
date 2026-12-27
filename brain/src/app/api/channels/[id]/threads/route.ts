import { withOwner } from "@/lib/auth";
import { listThreadSummaries } from "@/lib/channels/manage";
import { json } from "@/lib/http";
import { ownerTenantDeps } from "@/lib/tenancy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Owner secret only: one channel's threads (no participants or text), most recent first. */
export const GET = withOwner<{ id: string }>(async (_req, { deps, params }) =>
  json({ items: await listThreadSummaries((await ownerTenantDeps(deps)).repos.channels, params.id) }, { headers: { "Cache-Control": "no-store" } }),
);
