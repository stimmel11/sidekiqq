import type { Deps } from "./deps";
import { PairCodeIndex } from "./platform/pair-codes";
import { depsForTenant, ownerTenantDeps } from "./tenancy";

/**
 * Pairing codes per tenant (docs/WEBAPP.md §3.1, slice A2-ii).
 *
 * New codes go to the global `g:pair` index with the tenant id, so the unauthenticated pair route
 * knows which tenant the device joins. The owner's codes still work from the legacy per-prefix key
 * (`<legacy prefix>:pair:<hash>`) when:
 *  - they were minted before this release (they expire within the code TTL), or
 *  - the owner tenant record is unreadable, which A1/A2-i treat as "keep working on the legacy
 *    owner scope" (deps without a tenant id).
 * That fallback only ever reads the owner's legacy prefix, so it can only pair owner devices.
 */

export type PairCode = { code: string; expiresAt: string };

/**
 * Mints a code for the tenant `deps` belong to. `base` is getDeps() (platform + owner legacy scope):
 * digits live in the owner's legacy store are skipped, and vice versa, so the two never clash.
 * Deps without a tenant id get a legacy code, which is only allowed on the owner's legacy prefix
 * (the only legacy prefix the pair route reads).
 */
export async function issuePairCode(base: Deps, deps: Deps, ttlSeconds: number, label?: string): Promise<PairCode> {
  const index = new PairCodeIndex(base.kv, base.clock);
  if (deps.tenant.id) return index.issue(deps.tenant.id, ttlSeconds, label, (code) => base.repos.pairing.has(code));
  if (deps.tenant.prefix !== base.tenant.prefix) throw new Error("pairing code needs a tenant id");
  return base.repos.pairing.issue(ttlSeconds, label, (code) => index.has(code));
}

/** Mints a code for the owner tenant (owner secret route and the owner dashboard). */
export async function issueOwnerPairCode(base: Deps, ttlSeconds: number, label?: string): Promise<PairCode> {
  return issuePairCode(base, await ownerTenantDeps(base), ttlSeconds, label);
}

/**
 * Consumes a code. Returns the deps of the tenant the device should be created in, plus the label
 * the code was minted with, or null (unknown, expired, used, or its tenant is gone or not active).
 * `base` is the platform plus the owner's legacy scope (getDeps()).
 */
export async function redeemPairCode(base: Deps, code: string): Promise<{ deps: Deps; label: string | null } | null> {
  const entry = await new PairCodeIndex(base.kv, base.clock).consume(code);
  if (entry) {
    const deps = await depsForTenant(base, entry.tenantId);
    return deps ? { deps, label: entry.label } : null;
  }
  const legacy = await base.repos.pairing.consume(code);
  if (!legacy) return null;
  return { deps: await ownerTenantDeps(base), label: legacy.label };
}

/** Per-IP attempt counter for the pair route (`g:rl:pair:*`). */
export function recordPairAttempt(base: Deps, ip: string): Promise<number> {
  return new PairCodeIndex(base.kv, base.clock).recordAttempt(ip);
}
