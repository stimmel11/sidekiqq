import type { Deps } from "../deps";
import { optional } from "../env";
import { globalKey, isCustomerTenantPrefix } from "../platform/keys";
import { accountProviderFor, ConnectedAccountIndex, takeOverIfOrphaned } from "../platform/connected-accounts";
import { depsForTenant, ownerTenantDeps } from "../tenancy";
import { isAllowedAccount, type AccountAllowlist, type AllowedEmailSetting } from "./allowed-account";

/**
 * One provider account per tenant, for the connect callbacks (docs/WEBAPP.md §3.4; accounts
 * slices A3-ii for Google, A3-iii for Microsoft). The flow reads the account's stable id from the
 * provider, hashes it (`accountIdFor`) and calls `claimConnectedAccount` before saving anything.
 *
 * Shared rules (both providers):
 * - A customer can never take the owner's mailbox: not the one `<PROVIDER>_ALLOWED_EMAIL` names,
 *   and not one the owner connected before its provider claimed accounts (no `accountId` on the
 *   stored connection: matched by address).
 * - Another tenant's claim refuses (`account_taken`) unless that tenant has provably lost the
 *   account and the claim is older than 10 minutes (`takeOverIfOrphaned`). Never from the owner.
 * - The legacy owner scope (no tenant id: the owner record is unreadable) can't claim; on a
 *   customer prefix that state is impossible, so it fails.
 * - Anything unreadable, or any error, keeps the existing claim.
 */

export type ClaimOutcome =
  | { kind: "claimed"; fresh: boolean; index: ConnectedAccountIndex }
  /** Legacy owner scope: connect without claiming. */
  | { kind: "unclaimed" }
  | { kind: "account_taken" }
  | { kind: "failed" };

function indexFor(deps: Deps, connectorId: string): ConnectedAccountIndex {
  const provider = accountProviderFor(connectorId);
  if (!provider) throw new Error(`connector ${connectorId} doesn't claim accounts`);
  return new ConnectedAccountIndex(deps.kv, provider, () => deps.clock().getTime());
}

/**
 * The owner's allowlisted mailbox (`envName`), when a provable customer signs in with it. Checked
 * before the claim, so it holds even before the owner has reconnected and claimed it.
 */
export function isOwnersAllowlistedMailbox(deps: Deps, guard: AccountAllowlist, envName: AllowedEmailSetting, email: string | undefined): boolean {
  const ownerMailbox = optional(envName)?.trim();
  return guard.kind === "none" && !!ownerMailbox && isCustomerTenantPrefix(deps.tenant.prefix) && isAllowedAccount(email, ownerMailbox);
}

/** Claims `accountId` for `deps`' tenant (see the rules above). `base` is the platform on the legacy owner scope. */
export async function claimConnectedAccount(deps: Deps, base: Deps, connectorId: string, accountId: string, email: string | undefined): Promise<ClaimOutcome> {
  const tenantId = deps.tenant.id;
  if (!tenantId) return isCustomerTenantPrefix(deps.tenant.prefix) ? { kind: "failed" } : { kind: "unclaimed" };
  const index = indexFor(deps, connectorId);
  if (isCustomerTenantPrefix(deps.tenant.prefix) && (await ownerHoldsUnclaimed(base, deps, connectorId, accountId, email))) return { kind: "account_taken" };
  let claim = await index.claim(accountId, tenantId);
  if (claim.kind === "taken") {
    claim = await takeOverIfOrphaned(index, accountId, tenantId, (holder) => holderStillHas(base, connectorId, holder, accountId), deps.clock().getTime());
  }
  if (claim.kind === "taken") return { kind: "account_taken" };
  return { kind: "claimed", fresh: claim.fresh, index };
}

/** Drops this tenant's own claim (never another tenant's). Best effort: logs and returns on error. */
export async function releaseConnectedAccount(deps: Deps, connectorId: string, accountId: string | undefined): Promise<void> {
  if (!accountId || !deps.tenant.id || !accountProviderFor(connectorId)) return;
  await indexFor(deps, connectorId)
    .release(accountId, deps.tenant.id)
    .catch((err) => console.warn(`[connections] ${connectorId}: could not release the account index entry`, (err as Error)?.name));
}

/**
 * Whether the holder tenant still has this account (see takeOverIfOrphaned). Fails closed: only a
 * provably gone holder is `lost` — its `g:tenant` record absent or readable as `deleting`, or its
 * connection for this connector absent or readable and naming another account. The owner tenant is
 * never `lost`; an unreadable owner id, tenant record or connection, or any error, is `holds`.
 */
export async function holderStillHas(base: Deps, connectorId: string, holderTenantId: string, accountId: string): Promise<"holds" | "lost"> {
  try {
    if (isCustomerTenantPrefix(base.tenant.prefix)) return "holds"; // no platform base: can't look, so never take over
    const ownerId = await base.tenants.ownerTenantId();
    if (ownerId === null || ownerId === holderTenantId) return "holds";
    const raw = await base.kv.get(globalKey("tenant", holderTenantId));
    if (raw === null) return "lost";
    const status = (JSON.parse(raw) as { status?: unknown })?.status;
    if (status === "deleting") return "lost";
    if (status !== "active") return "holds";
    const holder = await depsForTenant(base, holderTenantId);
    if (!holder || holder.tenant.id !== holderTenantId) return "holds";
    const found = await holder.connections.inspect(connectorId);
    if (found.kind === "missing") return "lost";
    if (found.kind === "unreadable") return "holds";
    return found.stored.accountId === accountId ? "holds" : "lost";
  } catch (err) {
    console.warn(`[${connectorId}] could not check an account holder; keeping its claim`, (err as Error)?.name);
    return "holds";
  }
}

/**
 * The owner's connection saved before its provider claimed accounts (no `accountId`), or by the
 * legacy scope (which can't claim), has no index entry. A customer is still refused that account:
 * same `accountId`, or no `accountId` and the same address. A connection with neither refuses every
 * customer (fail closed). Addresses are only labels and refusal signals: an Entra admin can set a
 * user's `mail`, so nothing is ever granted on an address.
 */
async function ownerHoldsUnclaimed(base: Deps, deps: Deps, connectorId: string, accountId: string, email: string | undefined): Promise<boolean> {
  if (isCustomerTenantPrefix(base.tenant.prefix)) return true; // no platform base: can't look, so refuse
  const owner = await ownerTenantDeps(base);
  if (owner.tenant.prefix === deps.tenant.prefix) return false;
  const stored = await owner.connections.load(connectorId);
  if (!stored) return false;
  if (stored.accountId) return stored.accountId === accountId;
  // No id and no address (an old unlabelled Outlook connect): we can't tell whose it is, so refuse
  // until the owner reconnects (which stores the id and claims it).
  if (!stored.account) return true;
  return isAllowedAccount(email, stored.account);
}
