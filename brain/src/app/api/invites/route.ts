import { z } from "zod";
import { withOwner } from "@/lib/auth";
import { HttpError, json } from "@/lib/http";
import { INVITE_MAX_TTL_DAYS, INVITE_NOTE_MAX, InviteIndex, normalizeInviteCode, signupMode } from "@/lib/platform/invites";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Owner secret only: invite codes for invite-only sign-up (docs/WEBAPP.md §3.3, accounts A3).
 * A code allows one new account to be created at Google sign-in; it names no tenant and gives no
 * access to the owner's data. Sign-in itself comes in a later A3 slice.
 */

const IssueBody = z
  .object({
    note: z.string().trim().max(INVITE_NOTE_MAX).optional(),
    ttlDays: z.number().int().min(1).max(INVITE_MAX_TTL_DAYS).optional(),
  })
  .strict()
  .default({});

const RevokeBody = z.object({ code: z.string().min(1).max(64) }).strict();

const MAX_BODY_BYTES = 4096;

async function readJson(req: Request): Promise<unknown> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, "Body too large");
  const text = await req.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) throw new HttpError(413, "Body too large");
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Body must be valid JSON");
  }
}

/** Mint a single-use invite: `{ note?, ttlDays? }` → `{ code, expiresAt, ttlSeconds, signupMode }`. */
export const POST = withOwner(async (req, { deps }) => {
  const body = IssueBody.parse(await readJson(req));
  const invite = await new InviteIndex(deps.kv, deps.clock).issue(body);
  return json({ ...invite, signupMode: signupMode() });
});

/**
 * Revoke an unused invite: `{ code }` → `{ revoked: boolean }`. Repeatable. A code that can't be an
 * invite (wrong length, a U, other symbols) is 400 `invalid_code`, so a typo isn't mistaken for
 * "already used".
 */
export const DELETE = withOwner(async (req, { deps }) => {
  const body = RevokeBody.parse(await readJson(req));
  if (!normalizeInviteCode(body.code)) throw new HttpError(400, "Not an invite code", "invalid_code");
  return json({ revoked: await new InviteIndex(deps.kv, deps.clock).revoke(body.code) });
});
