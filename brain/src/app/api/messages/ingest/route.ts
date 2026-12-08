import { withDevice } from "@/lib/auth";
import { HttpError, json } from "@/lib/http";
import { ingestMessages } from "@/lib/channels/ingest";
import { INGEST_MAX_BYTES, IngestMessagesRequestSchema, IngestMessagesResponseSchema } from "@/lib/models";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/messages/ingest — a phone reports messages it could read from allowlisted apps'
 * notifications (docs/CHANNELS.md §5.1). Device token only (phone kind), never the dashboard
 * session: browsers don't report messages. Tenant-scoped through the token's deps. Stores only;
 * nothing is sent and nothing is extracted yet.
 */
export const POST = withDevice(async (req, { device, deps }) => {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > INGEST_MAX_BYTES) throw new HttpError(413, "Body too large (max 64 KB)", "too_large");
  const raw = await req.text();
  if (Buffer.byteLength(raw, "utf8") > INGEST_MAX_BYTES) throw new HttpError(413, "Body too large (max 64 KB)", "too_large");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Body must be valid JSON");
  }
  const body = IngestMessagesRequestSchema.parse(parsed);
  const result = await ingestMessages(deps.repos.channels, device, body, deps.clock());
  return json(IngestMessagesResponseSchema.parse(result), { headers: { "Cache-Control": "no-store" } });
});
