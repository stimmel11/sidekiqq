import type { KV } from "@/lib/kv";
import { issueSession, type LoadedSession } from "@/lib/platform/sessions";

/**
 * A v2 dashboard session for tests: writes the `g:sess` record into `kv` (the test deps' store)
 * and returns the signed cookie value plus the session the store will hand back.
 */
export async function signSession(deps: { kv: KV; clock: () => Date }, secret: string = process.env.SESSION_SECRET!, now: Date = deps.clock()): Promise<{ value: string; session: LoadedSession }> {
  return issueSession(deps.kv, secret, { role: "owner", tenantId: null, now });
}

/** `<cookie name>=<value>` for a session issued into the current `setDeps` store. */
export async function sessionCookie(secret: string = process.env.SESSION_SECRET!, now?: Date): Promise<string> {
  const { getDeps } = await import("@/lib/deps");
  const { SESSION_COOKIE } = await import("@/lib/dashboard/session");
  const deps = getDeps();
  return `${SESSION_COOKIE}=${(await signSession(deps, secret, now ?? deps.clock())).value}`;
}

/** A correctly signed cookie value with no record behind it: passes the edge pre-check only. */
export async function signedOnly(secret: string = process.env.SESSION_SECRET!): Promise<string> {
  const { newSessionId, signSessionId } = await import("@/lib/dashboard/session");
  return signSessionId(secret, newSessionId());
}
