import { sha256 } from "./crypto";
import { tenantDeps, type Deps } from "./deps";
import type { DeviceRecord } from "./models";
import { DeviceTokenIndex } from "./platform/device-tokens";
import { tenantPrefixLookup } from "./platform/push-targets";
import { legacyOwnerPrefix } from "./platform/keys";
import type { TenantRecord } from "./platform/tenants";
import { DevicesRepo } from "./repos/devices";

/**
 * Accounts slice A2-i (docs/WEBAPP.md §3.1–3.2, §4): resolve the tenant a request belongs to.
 *
 * `base` is the platform plus the owner's legacy scope (what getDeps() returns). Device tokens are
 * looked up in the global `g:devtok` index first; a token with no usable global entry (missing, or
 * failing the tenant/device checks) falls back to the
 * legacy owner index (`<legacy prefix>:devtok:<hash>`) for the owner tenant only, and the global
 * entry is backfilled so the fallback runs once per device. Web sessions resolve through
 * `sessionTenantDeps`: owner sessions to the owner tenant, customer sessions (A3) to their own
 * active customer tenant only.
 *
 * The result's deps belong to one request. Customer tenants get fresh `tenantDeps` every time; the
 * owner tenant reuses `base` (its repos and connections already sit on the owner's prefix) with the
 * owner tenant id attached.
 */

/** Owner tenant record per base deps object. The id is claimed once with SET NX and never changes. */
const owners = new WeakMap<Deps, TenantRecord>();
/** When the owner record was last found unreadable, per base: retried after OWNER_RETRY_MS, logged once per window. */
const ownerFailures = new WeakMap<Deps, number>();
const OWNER_RETRY_MS = 60_000;

async function ownerRecord(base: Deps): Promise<TenantRecord | null> {
  const cached = owners.get(base);
  if (cached) return cached;
  const failedAt = ownerFailures.get(base);
  if (failedAt !== undefined && Date.now() - failedAt < OWNER_RETRY_MS) return null;
  try {
    const record = await base.tenants.ensureOwnerTenant();
    owners.set(base, record);
    ownerFailures.delete(base);
    return record;
  } catch (err) {
    // Same stance as owner sign-in (A1): a broken owner record is logged, and the owner keeps
    // working on the legacy scope (no tenant id, so nothing is written to the global index).
    ownerFailures.set(base, Date.now());
    console.error("[tenancy] owner tenant unavailable; using the legacy owner scope for a minute", err);
    return null;
  }
}

async function ownerTenantId(base: Deps): Promise<string | null> {
  if (base.tenant.id) return base.tenant.id;
  return (await ownerRecord(base))?.id ?? null;
}

/**
 * The owner tenant. While its record still names the legacy prefix (always, until the optional
 * §3.2 move), that is `base` with the owner tenant id attached; once the record names its own
 * `t:` prefix, fresh deps are built from the record. `base` unchanged if the record is unavailable.
 */
export async function ownerTenantDeps(base: Deps): Promise<Deps> {
  if (base.tenant.id) return base;
  const record = await ownerRecord(base);
  if (!record) return base;
  if (record.prefix !== legacyOwnerPrefix()) {
    return { ...base, ...tenantDeps(base, { id: record.id, prefix: record.prefix }) };
  }
  return {
    ...base,
    tenant: { id: record.id, prefix: base.tenant.prefix },
    // Devices created for the owner (pairing, browser sign-in) also write the global token index.
    // (connectors()/senders() still close over `base`, whose tenant.id is null: same prefix.)
    repos: { ...base.repos, devices: new DevicesRepo(base.kv, base.tenant.prefix, base.clock, record.id, tenantPrefixLookup(base.tenants)) },
    // Push targets registered as the owner claim the global g:push/g:fcm entries with the tenant id (A2-iv).
    webPushSubs: base.webPushSubs.withScope({ tenantId: record.id, prefixOf: tenantPrefixLookup(base.tenants) }),
  };
}

/** A customer tenant's deps, built fresh from its record's prefix. */
export function customerTenantDeps(base: Deps, record: TenantRecord): Deps {
  if (record.role !== "customer") throw new Error("not a customer tenant");
  return { ...base, ...tenantDeps(base, { id: record.id, prefix: record.prefix }) };
}

/**
 * The deps a loaded web session acts in (accounts A3, customer session readers), or null when the
 * session must be refused.
 *
 * - An owner session resolves to the owner tenant (`ownerTenantDeps`), as before.
 * - A customer session resolves to the tenant its record names, and only when that tenant's record
 *   is readable, `role: "customer"` and `status: "active"`, and is not the owner tenant. The owner
 *   tenant's id is a `t_…` id too, so the id alone proves nothing: a customer session naming it (or
 *   a missing, `deleting` or owner-role record) gets null and never the owner's data.
 *
 * Store errors propagate (the caller answers 500 and nothing is read). The session itself must
 * already be verified (`loadSession`).
 */
export async function sessionTenantDeps(base: Deps, session: { role: "owner" | "customer"; tenantId: string | null }): Promise<Deps | null> {
  if (session.role === "owner") return ownerTenantDeps(base);
  if (session.role !== "customer" || typeof session.tenantId !== "string") return null;
  const tenantId = session.tenantId;
  if (tenantId === (await base.tenants.ownerTenantId())) return null;
  const record = await base.tenants.get(tenantId);
  if (!record || record.id !== tenantId || record.role !== "customer" || record.status !== "active") return null;
  const deps = customerTenantDeps(base, record);
  return deps.tenant.id === tenantId && deps.tenant.prefix !== base.tenant.prefix ? deps : null;
}

export type ResolvedDevice = { device: DeviceRecord; deps: Deps };

/** A device that the token names, or null. Checks the record itself: an index entry alone never authenticates. */
async function verified(deps: Deps, deviceId: string, tokenHash: string): Promise<DeviceRecord | null> {
  const device = await deps.repos.devices.get(deviceId);
  if (!device || device.revoked || device.tokenHash !== tokenHash) return null;
  return device;
}

/**
 * The deps for a tenant named by a global index entry (`g:devtok`, `g:pair`), or null when the
 * tenant is unknown, not `active`, or its record doesn't resolve to that same id. The owner
 * tenant resolves through `ownerTenantDeps` (its record is cached per process).
 */
export async function depsForTenant(base: Deps, tenantId: string): Promise<Deps | null> {
  if (tenantId === (await ownerTenantId(base))) return ownerTenantDeps(base);
  const record = await base.tenants.get(tenantId);
  if (!record || record.status !== "active") return null;
  const deps = record.role === "owner" ? await ownerTenantDeps(base) : customerTenantDeps(base, record);
  return deps.tenant.id === tenantId ? deps : null;
}

async function viaGlobalIndex(base: Deps, index: DeviceTokenIndex, tokenHash: string): Promise<ResolvedDevice | null> {
  const entry = await index.get(tokenHash);
  if (!entry) return null;
  const deps = await depsForTenant(base, entry.tenantId);
  if (!deps) return null;
  const device = await verified(deps, entry.deviceId, tokenHash);
  return device ? { device, deps } : null;
}

/**
 * Resolves a device bearer token to its device and its tenant's deps, or null.
 * Global index first; then the owner's legacy index (owner tenant only), with a one-time backfill.
 */
export async function resolveDeviceToken(base: Deps, token: string): Promise<ResolvedDevice | null> {
  const tokenHash = sha256(token);
  const index = new DeviceTokenIndex(base.kv);
  const global = await viaGlobalIndex(base, index, tokenHash);
  if (global) return global;

  // Legacy owner fallback (§3.2). `base` is the owner's legacy scope, so this can only find the
  // owner's devices; a customer's token is never looked up under any prefix but its own.
  const device = await base.repos.devices.findByToken(token);
  if (!device) return null;
  const deps = await ownerTenantDeps(base);
  if (deps.tenant.id) {
    // Backfill so the fallback runs once. A missing or unreadable entry, or one naming this same
    // device under another tenant (it failed the checks above), is replaced; an entry for any
    // other device is never repointed.
    const tenantId = deps.tenant.id;
    try {
      const existing = await index.get(tokenHash);
      if (existing === null || existing.deviceId === device.id) await index.put(tokenHash, { tenantId, deviceId: device.id });
    } catch (err) {
      console.error("[tenancy] device-token backfill failed", err);
    }
  }
  return { device, deps };
}
