import { z } from "zod";
import type { KV } from "../kv";
import { randomToken, sha256 } from "../crypto";
import { globalKey, isTenantId } from "./keys";

/**
 * Single-use Google sign-in states (docs/WEBAPP.md §3.3).
 *
 *   g:signin:<sha256(state)> → { purpose, nonce, verifier, browser, next, session, ended, tenantId, invite?, timezone?, createdAt }, TTL 10 min
 *
 * `browser` is sha256 of a random value also set in this browser's `__Host-skq_signin` cookie, so
 * only the browser that started the flow can finish it (login CSRF). `session` (linking only) is
 * the `sessionHash` of the signed-in session that started it, `ended` its ended-marker handle;
 * `tenantId` is the owner tenant. `invite` (sign-up only) is the hash of the invite code, never the code;
 * `timezone` (sign-up only) is the browser's time zone for the new account's profile.
 * GETDEL: a state is consumed by the first callback that names it, whatever the outcome.
 */

export const SIGNIN_STATE_TTL_SECONDS = 600;

const HASH = /^[0-9a-f]{64}$/;
const StateSchema = z.object({
  purpose: z.enum(["signin", "link", "signup"]),
  nonce: z.string().min(16).max(128),
  verifier: z.string().min(43).max(128),
  browser: z.string().regex(HASH),
  next: z.string().max(512),
  session: z.string().regex(HASH).nullable(),
  /** Linking only: the session's ended-marker handle (`sessionEndedMarker`), checked at the callback. */
  ended: z.string().regex(HASH).nullable(),
  tenantId: z.string().refine(isTenantId).nullable(),
  /** Sign-up only: `inviteHash` of the invite code typed on the login page (null in open mode). Consumed at the callback. */
  invite: z.string().regex(HASH).nullable().optional(),
  /**
   * Sign-up only: the browser's IANA time zone from the login page (already normalized by
   * `normalizeTimeZone`; null when the page sent none or an unusable one). Written to the new
   * tenant's profile at the callback.
   */
  timezone: z.string().min(1).max(64).nullable().optional(),
  createdAt: z.iso.datetime(),
});
export type SignInState = z.infer<typeof StateSchema>;

function key(state: string): string {
  return globalKey("signin", sha256(state));
}

/** Writes a fresh state and returns its opaque value (sent to Google, returned to the callback). */
export async function issueSignInState(kv: KV, record: SignInState): Promise<string> {
  const state = randomToken(32);
  const created = await kv.set(key(state), JSON.stringify(StateSchema.parse(record)), { nx: true, exSeconds: SIGNIN_STATE_TTL_SECONDS });
  if (!created) throw new Error("sign-in state collision");
  return state;
}

/** Consumes a state. Null when unknown, expired, already used or unreadable. */
export async function consumeSignInState(kv: KV, state: string): Promise<SignInState | null> {
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(state)) return null;
  const raw = await kv.getdel(key(state));
  if (raw === null) return null;
  try {
    const parsed = StateSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // fall through
  }
  console.error("[signin] unreadable sign-in state");
  return null;
}
