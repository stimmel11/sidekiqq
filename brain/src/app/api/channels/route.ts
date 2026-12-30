import { withOwner } from "@/lib/auth";
import { listChannelSummaries } from "@/lib/channels/manage";
import { json } from "@/lib/http";
import { ownerTenantDeps } from "@/lib/tenancy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Owner secret only: the owner tenant's message channels, oldest first (docs/CHANNELS.md §7). */
export const GET = withOwner(async (_req, { deps }) =>
  json({ items: await listChannelSummaries((await ownerTenantDeps(deps)).repos.channels) }, { headers: { "Cache-Control": "no-store" } }),
);
