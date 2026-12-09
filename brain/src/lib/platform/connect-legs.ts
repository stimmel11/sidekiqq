import { z } from "zod";
import type { KV } from "../kv";
import { sha256 } from "../crypto";
import type { Deps } from "../deps";
import { OAUTH_STATE_TTL_SECONDS } from "../connectors/store";
import { globalKey, isCustomerTenantPrefix, isTenantId } from "./keys";

/**
 * Global indexes for the unauthenticated browser legs of a connect (docs/WEBAPP.md §3.1, §3.4;
 * slice A2-iii).
 *
 *   g:ticket:<sha256(ticket)>  → { tenantId, connectorId }, TTL 5 min, single use (GETDEL)
 *   g:oauth:<sha256(state)>    → { tenantId, connectorId }, TTL 10 min, single use (GETDEL)
 *
 * A signed-in tenant mints the ticket (and, when it opens the provider, the OAuth `state`), but
 * the browser redeems them on routes with no session or device token: `GET
 * /api/connections/:id/connect?ticket=` and the provider's redirect to the callback. The entry is
 * how those legs find the tenant; the callback never takes a tenant from a query parameter.
 * Nonces are never stored in the clear. The PKCE verifier stays under the tenant's own prefix
 * (`ConnectionStore.issueState`), so an entry alone can't complete a connect: the tenant's state
 * must still be there, and the provider must accept the code with that verifier.
 *
 * An entry only names a tenant: callers resolve it with `depsForTenant`, which refuses a tenant
 * that is missing, not `active`, or whose record doesn't match.
 */

const ConnectorIdRe = /^[a-z][a-z0-9-]{0,39}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;

const EntrySchema = z.object({
  tenantId: z.string().refine(isTenantId, "invalid tenant id"),
  connectorId: z.string().regex(ConnectorIdRe, "invalid connector id"),
});
export type ConnectLegEntry = z.infer<typeof EntrySchema>;

export type ConnectLegKind = "ticket" | "oauth";

/**
 * What a consume found. `absent`: no global entry (the nonce may be a legacy owner one).
 * `unreadable`: an entry existed but was corrupt; it is destroyed and must never fall back.
 */
export type ConsumedLeg = { kind: "found"; entry: ConnectLegEntry } | { kind: "absent" } | { kind: "unreadable" };

export class ConnectLegIndex {
  constructor(private readonly kv: KV) {}

  private key(kind: ConnectLegKind, nonce: string): string {
    return globalKey(kind, sha256(nonce));
  }

  /** Writes the entry. Throws if the nonce is malformed or (vanishingly unlikely) already taken. */
  async put(kind: ConnectLegKind, nonce: string, entry: ConnectLegEntry, ttlSeconds: number): Promise<void> {
    if (!NONCE_RE.test(nonce)) throw new Error("invalid nonce");
    const value = JSON.stringify(EntrySchema.parse(entry));
    const ok = await this.kv.set(this.key(kind, nonce), value, { nx: true, exSeconds: ttlSeconds });
    if (!ok) throw new Error(`${kind} nonce already in use`);
  }

  /** Reads and destroys the entry (GETDEL), whether or not it is readable. */
  async consume(kind: ConnectLegKind, nonce: string): Promise<ConsumedLeg> {
    if (!NONCE_RE.test(nonce)) return { kind: "absent" };
    const raw = await this.kv.getdel(this.key(kind, nonce));
    if (raw === null) return { kind: "absent" };
    try {
      const parsed = EntrySchema.safeParse(JSON.parse(raw));
      if (parsed.success) return { kind: "found", entry: parsed.data };
    } catch {
      // fall through
    }
    console.error(`[connect] unreadable global ${kind} entry`);
    return { kind: "unreadable" };
  }
}

/**
 * Creates the single-use OAuth `state` for a connect and returns it. Every OAuth flow calls this
 * (never `ConnectionStore.issueState` directly; test/oauth-legs.test.ts checks): the PKCE verifier
 * goes under the tenant's prefix, and when the tenant is known the global `g:oauth` entry tells the
 * callback which tenant it belongs to. Deps without a tenant id (the owner's legacy scope while the
 * owner record is unreadable) get a legacy-only state, which the callback's owner fallback finds.
 */
export async function issueOAuthState(deps: Pick<Deps, "kv" | "tenant" | "connections">, connectorId: string, codeVerifier: string): Promise<string> {
  // Only the owner's legacy scope may lack a tenant id; a customer prefix without one is a bug.
  if (!deps.tenant.id && isCustomerTenantPrefix(deps.tenant.prefix)) throw new Error("OAuth state needs a tenant id");
  const state = await deps.connections.issueState(connectorId, codeVerifier);
  if (deps.tenant.id) {
    await new ConnectLegIndex(deps.kv).put("oauth", state, { tenantId: deps.tenant.id, connectorId }, OAUTH_STATE_TTL_SECONDS);
  }
  return state;
}
