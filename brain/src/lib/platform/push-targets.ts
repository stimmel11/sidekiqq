import { z } from "zod";
import type { KV } from "../kv";
import { sha256 } from "../crypto";
import { globalKey, isAllowedTenantPrefix, isTenantId } from "./keys";
import type { TenantRegistry } from "./tenants";

/**
 * Global push-target index (docs/WEBAPP.md §3.1 and §5, accounts slice A2-iv).
 *
 *   g:push:<sha256(endpoint)> → { tenantId, deviceId }   a browser's Web Push subscription
 *   g:fcm:<sha256(token)>     → { tenantId, deviceId }   a native app's FCM token
 *
 * One push target belongs to one device in one tenant. When a device registers a target, the
 * stores (`WebPushStore`, `DevicesRepo`) read the entry, take the target off whichever device in
 * whichever tenant held it, and point the entry at the new device. Before each send they check
 * the entry again, so even if that release failed, a browser or phone reused by another account
 * never gets the previous account's alerts.
 *
 * The entry is routing only, never authentication: it holds no secret and nothing reads a
 * subscription or token from it. A missing entry (targets registered before A2-iv) means
 * "unclaimed": delivery carries on as before, and the next registration writes it. An unreadable
 * entry is treated as missing.
 */

export type PushTargetKind = "push" | "fcm";

const EntrySchema = z.object({
  tenantId: z.string().refine(isTenantId, "invalid tenant id"),
  deviceId: z.string().min(1).max(128),
});
export type PushTargetEntry = z.infer<typeof EntrySchema>;

/** Finds a tenant's prefix by id, or null when the tenant is unknown or its record is unusable. */
export type TenantPrefixLookup = (tenantId: string) => Promise<string | null>;

/**
 * What a store needs to keep the global index: its own tenant id (null for the legacy owner scope
 * before the owner record is read) and a way to reach another tenant's prefix to release a target.
 */
export interface PushTargetScope {
  tenantId: string | null;
  prefixOf: TenantPrefixLookup;
}

export class PushTargetIndex {
  constructor(
    private readonly kv: KV,
    private readonly kind: PushTargetKind,
  ) {}

  private key(target: string): string {
    if (!target) throw new Error("empty push target");
    return globalKey(this.kind, sha256(target));
  }

  /** The entry for a target, or null when missing or unreadable. */
  async get(target: string): Promise<PushTargetEntry | null> {
    const raw = await this.kv.get(this.key(target));
    if (raw === null) return null;
    try {
      const parsed = EntrySchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    } catch {
      // fall through
    }
    console.error(`[push-targets] unreadable global ${this.kind} entry`);
    return null;
  }

  async put(target: string, entry: PushTargetEntry): Promise<void> {
    await this.kv.set(this.key(target), JSON.stringify(EntrySchema.parse(entry)));
  }

  /**
   * Deletes the entry only if it still names this device (and this tenant, when known), so one
   * tenant clearing its own target can never drop another tenant's claim. An unreadable entry is
   * removed: it routes nothing.
   */
  async delIfMatches(target: string, match: { deviceId: string; tenantId: string | null }): Promise<void> {
    const key = this.key(target);
    const raw = await this.kv.get(key);
    if (raw === null) return;
    let entry: PushTargetEntry | null = null;
    try {
      const parsed = EntrySchema.safeParse(JSON.parse(raw));
      if (parsed.success) entry = parsed.data;
    } catch {
      entry = null;
    }
    if (entry && !isSelf(entry, match.deviceId, match.tenantId)) return;
    await this.kv.del(key);
  }
}

/**
 * True when `entry` names this device. Device ids are random, so without a tenant id (legacy owner
 * scope) the device id alone decides; with one, the tenant must match too.
 */
export function isSelf(entry: PushTargetEntry, deviceId: string, tenantId: string | null): boolean {
  return entry.deviceId === deviceId && (tenantId === null || entry.tenantId === tenantId);
}

/** May this device send to the target? Yes when nobody has claimed it (pre-A2-iv) or it claimed it itself. */
export function mayDeliverTo(entry: PushTargetEntry | null, deviceId: string, tenantId: string | null): boolean {
  return entry === null || isSelf(entry, deviceId, tenantId);
}

/** Tenant id → prefix through the registry (validated records only; `deleting` tenants still resolve, so their targets can be released). */
export function tenantPrefixLookup(tenants: TenantRegistry): TenantPrefixLookup {
  return async (tenantId) => {
    try {
      const record = await tenants.get(tenantId);
      if (!record || record.id !== tenantId) return null;
      return isAllowedTenantPrefix(record.prefix, record.id, record.role) ? record.prefix : null;
    } catch (err) {
      console.error("[push-targets] tenant lookup failed", (err as Error)?.message);
      return null;
    }
  };
}
