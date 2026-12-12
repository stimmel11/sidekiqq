import type { KV } from "../kv";
import { DeviceRecordSchema, type DeviceKind, type DeviceRecord } from "../models";
import { randomToken, sha256 } from "../crypto";
import { newId } from "../util";
import { Collection } from "./collection";
import { DeviceTokenIndex } from "../platform/device-tokens";
import { isSelf, mayDeliverTo, PushTargetIndex, type PushTargetEntry, type TenantPrefixLookup } from "../platform/push-targets";

/**
 * Device records with revocation kept outside the record, in `<prefix>:devices:revoked` (id → when).
 * Updates are read-modify-write with no compare-and-set, and "last seen" isn't awaited (a frozen
 * function can finish it much later), so a stale copy can overwrite `revoked: true`. Every read
 * overlays this hash, so nothing but pairing again brings a revoked device back.
 */
class DeviceCollection extends Collection<DeviceRecord> {
  private readonly revokedKey: string;
  constructor(
    private readonly store: KV,
    prefix: string,
  ) {
    super(store, prefix, "devices", DeviceRecordSchema);
    this.revokedKey = `${prefix}:devices:revoked`;
  }

  async markRevoked(id: string, at: Date): Promise<void> {
    await this.store.hset(this.revokedKey, id, at.toISOString());
  }

  override async get(id: string): Promise<DeviceRecord | null> {
    const d = await super.get(id);
    if (!d || d.revoked) return d;
    return (await this.store.hget(this.revokedKey, id)) === null ? d : { ...d, revoked: true };
  }

  override async all(): Promise<DeviceRecord[]> {
    const rows = await super.all();
    if (rows.every((d) => d.revoked)) return rows;
    const revoked = await this.store.hgetall(this.revokedKey);
    return rows.map((d) => (!d.revoked && Object.hasOwn(revoked, d.id) ? { ...d, revoked: true } : d));
  }
}

/**
 * Paired devices. Only a SHA-256 hash of each bearer token is stored; a lookup index
 * `<prefix>:devtok:<hash>` -> deviceId makes auth O(1).
 *
 * Accounts A2-i: when the repo knows its tenant id, `create` also writes the global
 * `g:devtok:<hash>` → `{ tenantId, deviceId }` entry that tells auth which tenant a token belongs
 * to, and `revoke` always removes that entry if it still points at this device.
 *
 * Accounts A2-iv: with `prefixOf`, FCM tokens are also claimed in the global
 * `g:fcm:<sha256(token)>` → `{ tenantId, deviceId }` index (`lib/platform/push-targets.ts`):
 * `setFcmToken` takes the token off whichever device held it in any tenant, and `pushTokens` /
 * `mayPush` refuse a token another device has claimed since. The per-prefix de-dup still runs.
 */
export class DevicesRepo {
  private readonly col: DeviceCollection;
  private readonly tokens: DeviceTokenIndex;
  private readonly fcm: PushTargetIndex;
  constructor(
    private readonly kv: KV,
    private readonly prefix: string,
    private readonly clock: () => Date = () => new Date(),
    /** This repo's tenant; null for the legacy owner scope before its tenant id is known. */
    private readonly tenantId: string | null = null,
    /** Keeps the global `g:fcm` index; without it (tests, release helpers) only this prefix is touched. */
    private readonly prefixOf: TenantPrefixLookup | null = null,
  ) {
    this.col = new DeviceCollection(kv, prefix);
    this.tokens = new DeviceTokenIndex(kv);
    this.fcm = new PushTargetIndex(kv, "fcm");
  }

  private tokenKey(hash: string) {
    return `${this.prefix}:devtok:${hash}`;
  }

  /** Create a device and return its plaintext token (shown once, never stored). */
  async create(kind: DeviceKind, name?: string): Promise<{ device: DeviceRecord; token: string }> {
    const token = `skq_${randomToken(32)}`;
    const tokenHash = sha256(token);
    const device = await this.col.put({
      id: newId("dev"),
      kind,
      ...(name ? { name } : {}),
      tokenHash,
      createdAt: this.clock().toISOString(),
      revoked: false,
    });
    await this.kv.set(this.tokenKey(tokenHash), device.id);
    if (this.tenantId) {
      try {
        await this.tokens.put(tokenHash, { tenantId: this.tenantId, deviceId: device.id });
      } catch (err) {
        // Don't leave a live device behind whose token was never handed out.
        await this.col.put({ ...device, revoked: true }).catch(() => undefined);
        await this.kv.del(this.tokenKey(tokenHash)).catch(() => undefined);
        throw err;
      }
    }
    return { device, token };
  }

  async findByToken(token: string): Promise<DeviceRecord | null> {
    const id = await this.kv.get(this.tokenKey(sha256(token)));
    if (!id) return null;
    const device = await this.col.get(id);
    if (!device || device.revoked || device.tokenHash !== sha256(token)) return null;
    return device;
  }

  get(id: string) {
    return this.col.get(id);
  }

  list() {
    return this.col.all();
  }

  async touch(id: string): Promise<void> {
    const d = await this.col.get(id);
    if (!d) return;
    // Avoid a write on every request: refresh at most every 5 minutes.
    if (d.lastSeenAt && Date.now() - Date.parse(d.lastSeenAt) < 5 * 60_000) return;
    await this.col.put({ ...d, lastSeenAt: this.clock().toISOString() });
  }

  async setFcmToken(id: string, fcmToken: string, fcmDevice: string): Promise<DeviceRecord | null> {
    const d = await this.col.get(id);
    if (!d) return null;
    // Claim globally first (takes the token off a device in another tenant); if that fails, nothing changes here.
    await this.claimFcm(id, fcmToken);
    // An FCM token belongs to one app install. If another record still holds it (a re-paired phone
    // left a stale record behind), clear it there, so that record can't receive this device's
    // command nudges or be counted twice for alerts.
    for (const other of await this.col.all()) {
      if (other.id !== id && other.fcmToken === fcmToken) {
        const { fcmToken: _t, fcmDevice: _d, ...rest } = other;
        await this.col.put(rest);
      }
    }
    if (this.prefixOf && d.fcmToken && d.fcmToken !== fcmToken) {
      await this.fcm.delIfMatches(d.fcmToken, { deviceId: id, tenantId: this.tenantId });
    }
    return this.col.put({ ...d, fcmToken, fcmDevice });
  }

  /** Forget a token FCM reported invalid, on every record here that holds it (and their global claims). */
  async clearFcmToken(fcmToken: string): Promise<void> {
    for (const d of await this.col.all()) {
      if (d.fcmToken === fcmToken) {
        const { fcmToken: _t, fcmDevice: _d, ...rest } = d;
        await this.col.put(rest);
        if (this.prefixOf) await this.fcm.delIfMatches(fcmToken, { deviceId: d.id, tenantId: this.tenantId });
      }
    }
  }

  /** Removes `fcmToken` from one device only while it still holds exactly that token. Touches no global entry. */
  async dropFcmTokenFrom(id: string, fcmToken: string): Promise<void> {
    const d = await this.col.get(id);
    if (!d || d.fcmToken !== fcmToken) return;
    const { fcmToken: _t, fcmDevice: _d, ...rest } = d;
    await this.col.put(rest);
  }

  /**
   * Points `g:fcm` for this token at this device, first taking the token off whichever device held
   * it (any tenant). Without a tenant id it releases the holder and deletes the entry only if that worked.
   */
  private async claimFcm(id: string, fcmToken: string): Promise<void> {
    if (!this.prefixOf) return;
    const entry = await this.fcm.get(fcmToken);
    const foreign = entry !== null && !isSelf(entry, id, this.tenantId);
    const released = foreign ? await this.releaseFcm(entry, fcmToken) : true;
    if (this.tenantId) await this.fcm.put(fcmToken, { tenantId: this.tenantId, deviceId: id });
    // No tenant id: drop a foreign claim only if its holder really lost the token (see WebPushStore.claim).
    else if (foreign && released) await this.fcm.delIfMatches(fcmToken, entry);
  }

  /** Best effort: if it fails, that tenant's `pushTokens`/`mayPush` still refuse the token. */
  private async releaseFcm(entry: PushTargetEntry, fcmToken: string): Promise<boolean> {
    try {
      const prefix = await this.prefixOf!(entry.tenantId);
      if (!prefix) return true;
      await new DevicesRepo(this.kv, prefix, this.clock).dropFcmTokenFrom(entry.deviceId, fcmToken);
      return true;
    } catch (err) {
      console.warn("[devices] could not release an FCM token from its previous device; delivery checks still refuse it", (err as Error)?.message);
      return false;
    }
  }

  /**
   * May this device be pushed on `fcmToken`? False once another device (in any tenant) has
   * registered the same token; the stale copy is dropped here. True when nobody has claimed it.
   */
  async mayPush(id: string, fcmToken: string): Promise<boolean> {
    if (!this.prefixOf) return true;
    if (mayDeliverTo(await this.fcm.get(fcmToken), id, this.tenantId)) return true;
    await this.dropFcmTokenFrom(id, fcmToken);
    return false;
  }

  async revoke(id: string): Promise<boolean> {
    const d = await this.col.get(id);
    if (!d) return false;
    await this.col.markRevoked(id, this.clock()); // first: a stale write can't undo this one
    await this.col.put({ ...d, revoked: true });
    await this.kv.del(this.tokenKey(d.tokenHash));
    await this.tokens.delIfMatches(d.tokenHash, { deviceId: d.id, tenantId: this.tenantId });
    if (d.fcmToken && this.prefixOf) await this.fcm.delIfMatches(d.fcmToken, { deviceId: d.id, tenantId: this.tenantId });
    return true;
  }

  /** FCM tokens of live devices, minus any another device has claimed since (see `mayPush`). */
  async pushTokens(): Promise<string[]> {
    const out: string[] = [];
    for (const d of await this.col.all()) {
      if (d.revoked || !d.fcmToken) continue;
      try {
        if (await this.mayPush(d.id, d.fcmToken)) out.push(d.fcmToken);
      } catch (err) {
        // Fail closed for this token only (alerts carry content); the other devices still get it,
        // and deliverAlert doesn't throw after Web Push already went out.
        console.warn(`[devices] could not check the FCM claim for ${d.id}; skipping it for this alert`, (err as Error)?.message);
      }
    }
    return out;
  }
}
