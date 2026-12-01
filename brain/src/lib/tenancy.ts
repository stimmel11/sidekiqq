import { sha256 } from "./crypto";
import { tenantDeps, type Deps } from "./deps";
import type { DeviceRecord } from "./models";
import { DeviceTokenIndex } from "./platform/device-tokens";
import type { TenantRecord } from "./platform/tenants";
import { DevicesRepo } from "./repos/devices";

/**
 * Accounts slice A2-i (docs/WEBAPP.md §3.1–3.2, §4): resolve the tenant a request belongs to.
 *
 * `base` is the platform plus the owner's legacy scope (what getDeps() returns). Device tokens are
 * looked up in the global `g:devtok` index first; a token with no global entry falls back to the
 * legacy owner index (`<legacy prefix>:devtok:<hash>`) for the owner tenant only, and the global
 * entry is backfilled so the fallback runs once per device. Dashboard sessions are owner-only until
 * Google sign-in (A3), so they resolve to the owner tenant.
 *
 * The result's deps belong to one request. Customer tenants get fresh `tenantDeps` every time; the
 * owner tenant reuses `base` (its repos and connections already sit on the owner's prefix) with the
 * owner tenant id attached.
 */

/** Owner tenant id per base deps object. The id is claimed once with SET NX and never changes. */
const ownerIds = new WeakMap<Deps, string>();

async function ownerTenantId(base: Deps): Promise<string | null> {
  if (base.tenant.id) return base.tenant.id;
  const cached = ownerIds.get(base);
  if (cached) return cached;
  try {
    const id = (await base.tenants.ensureOwnerTenant()).id;
    ownerIds.set(base, id);
    return id;
  } catch (err) {
    // Same stance as owner sign-in (A1): a broken owner record is logged, and the owner keeps
    // working on the legacy scope (no tenant id, so nothing is written to the global index).
    console.error("[tenancy] owner tenant unavailable; using the legacy owner scope", err);
    return null;
  }
}

/** The owner tenant: `base` with the owner tenant id attached (or `base` unchanged if the record is unavailable). */
export async function ownerTenantDeps(base: Deps): Promise<Deps> {
  if (base.tenant.id) return base;
  const id = await ownerTenantId(base);
  if (!id) return base;
  return {
    ...base,
    tenant: { id, prefix: base.tenant.prefix },
    // Devices created for the owner (pairing, browser sign-in) also write the global token index.
    repos: { ...base.repos, devices: new DevicesRepo(base.kv, base.tenant.prefix, base.clock, id) },
  };
}

/** A customer tenant's deps, built fresh from its record's prefix. */
export function customerTenantDeps(base: Deps, record: TenantRecord): Deps {
  if (record.role !== "customer") throw new Error("not a customer tenant");
  return { ...base, ...tenantDeps(base, { id: record.id, prefix: record.prefix }) };
}

export type ResolvedDevice = { device: DeviceRecord; deps: Deps };

/** A device that the token names, or null. Checks the record itself: an index entry alone never authenticates. */
async function verified(deps: Deps, deviceId: string, tokenHash: string): Promise<DeviceRecord | null> {
  const device = await deps.repos.devices.get(deviceId);
  if (!device || device.revoked || device.tokenHash !== tokenHash) return null;
  return device;
}

async function viaGlobalIndex(base: Deps, index: DeviceTokenIndex, tokenHash: string): Promise<ResolvedDevice | null> {
  const entry = await index.get(tokenHash);
  if (!entry) return null;
  let deps: Deps;
  if (entry.tenantId === (await ownerTenantId(base))) {
    deps = await ownerTenantDeps(base);
  } else {
    const record = await base.tenants.get(entry.tenantId);
    if (!record || record.status !== "active") return null;
    deps = record.role === "owner" ? await ownerTenantDeps(base) : customerTenantDeps(base, record);
    if (deps.tenant.id !== entry.tenantId) return null;
  }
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
    // NX: never repoint an entry that already exists (e.g. a stale one for a revoked device).
    await index.put(tokenHash, { tenantId: deps.tenant.id, deviceId: device.id }, { nx: true }).catch((err) => {
      console.error("[tenancy] device-token backfill failed", err);
    });
  }
  return { device, deps };
}
