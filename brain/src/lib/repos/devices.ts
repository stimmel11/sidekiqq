import type { KV } from "../kv";
import { DeviceRecordSchema, type DeviceKind, type DeviceRecord } from "../models";
import { randomToken, sha256 } from "../crypto";
import { newId } from "../util";
import { Collection } from "./collection";
import { DeviceTokenIndex } from "../platform/device-tokens";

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
 */
export class DevicesRepo {
  private readonly col: DeviceCollection;
  private readonly tokens: DeviceTokenIndex;
  constructor(
    private readonly kv: KV,
    private readonly prefix: string,
    private readonly clock: () => Date = () => new Date(),
    /** This repo's tenant; null for the legacy owner scope before its tenant id is known. */
    private readonly tenantId: string | null = null,
  ) {
    this.col = new DeviceCollection(kv, prefix);
    this.tokens = new DeviceTokenIndex(kv);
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
    // An FCM token belongs to one app install. If another record still holds it (a re-paired phone
    // left a stale record behind), clear it there, so that record can't receive this device's
    // command nudges or be counted twice for alerts.
    for (const other of await this.col.all()) {
      if (other.id !== id && other.fcmToken === fcmToken) {
        const { fcmToken: _t, fcmDevice: _d, ...rest } = other;
        await this.col.put(rest);
      }
    }
    return this.col.put({ ...d, fcmToken, fcmDevice });
  }

  async clearFcmToken(fcmToken: string): Promise<void> {
    for (const d of await this.col.all()) {
      if (d.fcmToken === fcmToken) {
        const { fcmToken: _t, fcmDevice: _d, ...rest } = d;
        await this.col.put(rest);
      }
    }
  }

  async revoke(id: string): Promise<boolean> {
    const d = await this.col.get(id);
    if (!d) return false;
    await this.col.markRevoked(id, this.clock()); // first: a stale write can't undo this one
    await this.col.put({ ...d, revoked: true });
    await this.kv.del(this.tokenKey(d.tokenHash));
    await this.tokens.delIfMatches(d.tokenHash, { deviceId: d.id, tenantId: this.tenantId });
    return true;
  }

  async pushTokens(): Promise<string[]> {
    return (await this.col.all()).filter((d) => !d.revoked && d.fcmToken).map((d) => d.fcmToken as string);
  }
}
