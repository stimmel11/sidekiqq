import { withOwner } from "@/lib/auth";
import { SetChannelStatusRequestSchema, setChannelOnOff } from "@/lib/channels/manage";
import { json, parseJson } from "@/lib/http";
import { ownerTenantDeps } from "@/lib/tenancy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Owner secret only. `{ status: "active" | "paused" }` → `{ channel }`. Pausing stops the phone's
 * uploads for this channel (409 `channel_off`); stored messages are kept. Takes the ingest lock
 * (429 `busy` while an upload runs). Never sends anything.
 */
export const POST = withOwner<{ id: string }>(async (req, { deps, params }) => {
  const { status } = await parseJson(req, SetChannelStatusRequestSchema);
  const channel = await setChannelOnOff((await ownerTenantDeps(deps)).repos.channels, params.id, status);
  return json({ channel }, { headers: { "Cache-Control": "no-store" } });
});
