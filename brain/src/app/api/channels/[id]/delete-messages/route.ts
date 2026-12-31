import { withOwner } from "@/lib/auth";
import { DeleteChannelMessagesRequestSchema, deleteChannelMessages } from "@/lib/channels/manage";
import { json, parseJson } from "@/lib/http";
import { ownerTenantDeps } from "@/lib/tenancy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Owner secret only. `{ confirm: true }` → `{ channel, deletedMessages, deletedThreads,
 * keptMutedThreads }`: "delete what was collected" for a channel that is turned off (409
 * `channel_active` while it is on). Deletes the channel's stored messages and unmuted threads; muted
 * threads keep a bare record so the mute holds. Takes the ingest lock (429 `busy`). Never sends anything.
 */
export const POST = withOwner<{ id: string }>(async (req, { deps, params }) => {
  await parseJson(req, DeleteChannelMessagesRequestSchema);
  const result = await deleteChannelMessages((await ownerTenantDeps(deps)).repos.channels, params.id);
  return json(result, { headers: { "Cache-Control": "no-store" } });
});
