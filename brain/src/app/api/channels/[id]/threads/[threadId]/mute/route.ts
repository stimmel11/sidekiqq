import { withOwner } from "@/lib/auth";
import { MuteThreadRequestSchema, setThreadMuted } from "@/lib/channels/manage";
import { json, parseJson } from "@/lib/http";
import { ownerTenantDeps } from "@/lib/tenancy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Owner secret only. `{ muted: boolean }` → `{ thread }`. A muted thread's new messages are not
 * stored and the phone is told via `mutedThreads`; stored messages are kept. Takes the ingest lock
 * (429 `busy` while an upload runs). Never sends anything.
 */
export const POST = withOwner<{ id: string; threadId: string }>(async (req, { deps, params }) => {
  const { muted } = await parseJson(req, MuteThreadRequestSchema);
  const thread = await setThreadMuted((await ownerTenantDeps(deps)).repos.channels, params.id, params.threadId, muted);
  return json({ thread }, { headers: { "Cache-Control": "no-store" } });
});
