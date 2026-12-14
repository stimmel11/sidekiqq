import type { Deps } from "./deps";
import { randomToken } from "./crypto";
import { oauthFlow, type ConnectResult } from "./connectors/oauth";
import { ConnectLegIndex } from "./platform/connect-legs";
import { depsForTenant, ownerTenantDeps } from "./tenancy";

/**
 * The browser legs of a connect, per tenant (docs/WEBAPP.md §3.4, slice A2-iii).
 *
 * 1. A signed-in tenant mints a ticket (`issueConnectTicket`): global `g:ticket` entry naming the
 *    tenant and connector.
 * 2. The browser opens `GET /api/connections/:id/connect?ticket=`: `redeemConnectTicket` returns
 *    that tenant's deps, and the flow's `authUrl` writes the OAuth state (PKCE verifier under the
 *    tenant prefix, `g:oauth` entry globally; lib/platform/connect-legs.ts).
 * 3. The provider redirects to the callback: `completeConnect` finds the tenant from the
 *    `g:oauth` entry only, never from a query parameter, and refuses an entry for another connector.
 *
 * Owner fallback: tickets and states minted before this release, or while the owner tenant record
 * is unreadable (deps with no tenant id), live under the owner's legacy prefix. A nonce with no
 * global entry is looked up in the owner tenant only (its prefix is the legacy one until the
 * optional §3.2 move; after the move such old nonces simply fail as expired), so it can only ever
 * connect the owner tenant.
 * A global entry that exists but is unreadable or names another connector never falls back.
 */

export const CONNECT_TICKET_TTL_SECONDS = 300;

/**
 * Mints a single-use browser ticket for the tenant `deps` belong to. `base` is getDeps()
 * (platform + owner legacy scope). Deps without a tenant id get a legacy ticket, which is only
 * allowed on the owner's legacy prefix (the only legacy prefix the connect route reads).
 */
export async function issueConnectTicket(base: Deps, deps: Deps, connectorId: string, ttlSeconds = CONNECT_TICKET_TTL_SECONDS): Promise<string> {
  if (deps.tenant.id) {
    const ticket = randomToken(24);
    await new ConnectLegIndex(base.kv).put("ticket", ticket, { tenantId: deps.tenant.id, connectorId }, ttlSeconds);
    return ticket;
  }
  if (deps.tenant.prefix !== base.tenant.prefix) throw new Error("connect ticket needs a tenant id");
  return base.connections.issueConnectTicket(connectorId, ttlSeconds);
}

/**
 * Consumes a ticket for this connector. Returns the deps of the tenant that minted it, or null
 * (unknown, expired, used, unreadable, for another connector, or its tenant is gone or not active).
 */
export async function redeemConnectTicket(base: Deps, connectorId: string, ticket: string): Promise<Deps | null> {
  const found = await new ConnectLegIndex(base.kv).consume("ticket", ticket);
  if (found.kind === "unreadable") return null;
  if (found.kind === "found") {
    if (found.entry.connectorId !== connectorId) return null;
    return depsForTenant(base, found.entry.tenantId);
  }
  if (!(await base.connections.consumeConnectTicket(connectorId, ticket))) return null;
  return ownerTenantDeps(base);
}

/**
 * Handles a provider redirect for `connectorId`: finds the tenant the `state` belongs to and runs
 * the flow's `complete` with that tenant's deps. The tenant's state is destroyed afterwards
 * whatever the outcome (a cancelled or failed callback can't leave it to be replayed).
 * Throws only what the flow throws; callers map that to `failed`.
 */
export async function completeConnect(base: Deps, connectorId: string, query: URLSearchParams): Promise<ConnectResult> {
  const flow = oauthFlow(connectorId);
  if (!flow) return { code: "invalid" };
  const state = query.get("state");
  // No state: the flow reports invalid/cancelled without touching deps, so no tenant is resolved.
  if (!state) return flow.complete(base, query);

  const found = await new ConnectLegIndex(base.kv).consume("oauth", state);
  if (found.kind === "unreadable") return { code: "expired" };
  let deps: Deps | null;
  let stateConnector = connectorId;
  if (found.kind === "found") {
    deps = await depsForTenant(base, found.entry.tenantId);
    stateConnector = found.entry.connectorId;
    if (found.entry.connectorId !== connectorId) {
      await burnState(deps, stateConnector, state);
      return { code: "invalid" };
    }
    if (!deps) return { code: "expired" };
  } else {
    deps = await ownerTenantDeps(base);
  }
  try {
    return await flow.complete(deps, query, base);
  } finally {
    await burnState(deps, stateConnector, state);
  }
}

async function burnState(deps: Deps | null, connectorId: string, state: string): Promise<void> {
  if (!deps) return;
  try {
    await deps.connections.consumeState(connectorId, state);
  } catch (err) {
    console.warn("[connect] could not clear an OAuth state", (err as Error)?.message);
  }
}
