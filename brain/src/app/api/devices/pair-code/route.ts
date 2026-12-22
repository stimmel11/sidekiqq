import type { NextRequest } from "next/server";
import { z } from "zod";
import { requireOwnerOrSessionTenant } from "@/lib/auth";
import { getDeps } from "@/lib/deps";
import { config } from "@/lib/env";
import { errorResponse, HttpError, json } from "@/lib/http";
import { issuePairCode } from "@/lib/pairing";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({ label: z.string().trim().max(64).optional() }).default({});

/**
 * Mint a one-time 6-digit pairing code (default 10 min TTL) for the caller's own tenant
 * (accounts A3, docs/WEBAPP.md §3.3). Auth: the owner secret (`Authorization: Bearer
 * <OWNER_SECRET>` or `X-Owner-Secret`), or the signed-in dashboard session cookie with the
 * fail-closed same-origin check. A device token is refused. The tenant comes from the credential
 * only; the body has nothing that can name one (unknown fields are ignored).
 */
// The context is required (as in lib/auth.ts wrappers): `next build` rejects an optional second argument.
export async function POST(req: NextRequest, _ctx: { params: Promise<Record<string, never>> }): Promise<Response> {
  let res: Response;
  try {
    const base = getDeps();
    const { deps } = await requireOwnerOrSessionTenant(req, base);
    const text = await req.text();
    let raw: unknown = {};
    if (text.trim()) {
      try {
        raw = JSON.parse(text);
      } catch {
        throw new HttpError(400, "Body must be valid JSON");
      }
    }
    const body = Body.parse(raw);
    const ttl = config.pairCodeTtlSeconds();
    const { code, expiresAt } = await issuePairCode(base, deps, ttl, body.label || undefined);
    res = json({ code, expiresAt, ttlSeconds: ttl });
  } catch (err) {
    res = errorResponse(err);
  }
  res.headers.set("Cache-Control", "no-store");
  return res;
}
