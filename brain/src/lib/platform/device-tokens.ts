import { z } from "zod";
import type { KV } from "../kv";
import { globalKey, isTenantId } from "./keys";

/**
 * Global device-token index (docs/WEBAPP.md §3.1, slice A2-i).
 *
 *   g:devtok:<sha256(token)> → { tenantId, deviceId }
 *
 * A device token tells the brain which tenant it belongs to without trying every tenant. The
 * entry only points at a device; auth still reads the device record under that tenant's prefix
 * and checks `revoked` and the token hash, so a stale or forged entry never authenticates.
 *
 * The per-prefix `<prefix>:devtok:<hash>` index is still written next to it in this slice, so a
 * rollback to the previous release keeps every device working. The owner's devices paired before
 * A2 have no global entry: auth falls back to the legacy owner index once and backfills it (§3.2).
 */

const EntrySchema = z.object({
  tenantId: z.string().refine(isTenantId, "invalid tenant id"),
  deviceId: z.string().min(1).max(128),
});
export type DeviceTokenEntry = z.infer<typeof EntrySchema>;

const HASH_RE = /^[a-f0-9]{64}$/;

export class DeviceTokenIndex {
  constructor(private readonly kv: KV) {}

  private key(tokenHash: string): string {
    if (!HASH_RE.test(tokenHash)) throw new Error("invalid token hash");
    return globalKey("devtok", tokenHash);
  }

  /** The entry for a token hash, or null when missing or unreadable (an unreadable entry never authenticates). */
  async get(tokenHash: string): Promise<DeviceTokenEntry | null> {
    const raw = await this.kv.get(this.key(tokenHash));
    if (raw === null) return null;
    try {
      const parsed = EntrySchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    } catch {
      // fall through
    }
    console.error("[devtok] unreadable global device-token entry");
    return null;
  }

  /**
   * Writes the entry. `nx` (used by the legacy backfill) never replaces an existing entry, so a
   * backfill can't repoint a token another tenant already holds. Returns false when `nx` skipped it.
   */
  async put(tokenHash: string, entry: DeviceTokenEntry, opts: { nx?: boolean } = {}): Promise<boolean> {
    const value = EntrySchema.parse(entry);
    return this.kv.set(this.key(tokenHash), JSON.stringify(value), opts.nx ? { nx: true } : undefined);
  }

  /**
   * Deletes the entry only if it still points at this device (and this tenant, when known), so
   * revoking a device in one tenant can never drop another tenant's entry.
   */
  async delIfMatches(tokenHash: string, match: { deviceId: string; tenantId?: string | null }): Promise<void> {
    const key = this.key(tokenHash);
    const raw = await this.kv.get(key);
    if (raw === null) return;
    let entry: DeviceTokenEntry | null = null;
    try {
      const parsed = EntrySchema.safeParse(JSON.parse(raw));
      if (parsed.success) entry = parsed.data;
    } catch {
      entry = null;
    }
    // An unreadable entry can't authenticate anything; removing it on revoke is safe.
    if (entry && entry.deviceId !== match.deviceId) return;
    if (entry && match.tenantId && entry.tenantId !== match.tenantId) return;
    await this.kv.del(key);
  }
}
