import type { KV } from "../kv";
import { decrypt, encrypt, sha256 } from "../crypto";
import { WebPushSubscriptionSchema, type WebPushSubscription } from "../models";
import type { KeyRing } from "../connectors/store";

/**
 * Web Push subscriptions, one per `web` device (docs/WEBAPP.md §5).
 *
 *  - `<prefix>:webpush:dev:<deviceId>` holds the subscription (endpoint + keys) sealed with
 *    AES-256-GCM under TOKEN_ENCRYPTION_KEY, bound to the device id by the AAD. The endpoint is a
 *    capability URL and `keys.auth` is a secret, so neither sits in KV in the clear. (Accounts
 *    slice A4 moves this to the tenant DEK.)
 *  - `<prefix>:webpush:ep:<sha256(endpoint)>` → deviceId, so one browser subscription belongs to one
 *    device: registering it on device B clears it from device A. (Accounts slice A2 turns this into
 *    the global `g:push:` index across tenants.)
 *  - `<prefix>:webpush:backoff:<sha256(endpoint)>` exists while a push service has asked us to slow
 *    down (429); its TTL is the Retry-After.
 *  - `<prefix>:webpush:gone:<deviceId>` → sha256(endpoint) of the subscription the push service last
 *    reported gone (404/410) for this device, for 7 days. It lets the browser's
 *    `pushsubscriptionchange` re-register a rotated subscription even when a send noticed the old
 *    one was dead first (`replace`). Turning alerts off, sign-out and a new registration delete it.
 */
/** How long a push-service "gone" lets the browser's rotated subscription replace it. */
export const GONE_TTL_SECONDS = 7 * 24 * 60 * 60;

export class WebPushStore {
  constructor(
    private readonly kv: KV,
    private readonly prefix: string,
    private readonly keys: () => KeyRing,
  ) {}

  private devKey(deviceId: string) {
    return `${this.prefix}:webpush:dev:${deviceId}`;
  }
  private epKey(endpoint: string) {
    return `${this.prefix}:webpush:ep:${sha256(endpoint)}`;
  }
  private backoffKey(endpoint: string) {
    return `${this.prefix}:webpush:backoff:${sha256(endpoint)}`;
  }
  private goneKey(deviceId: string) {
    return `${this.prefix}:webpush:gone:${deviceId}`;
  }
  private aad(deviceId: string) {
    return `webpush:${deviceId}`;
  }

  async get(deviceId: string): Promise<WebPushSubscription | null> {
    return (await this.read(deviceId)).sub;
  }

  /** The sealed record as stored (for compare-before-write) and what it decrypts to. */
  private async read(deviceId: string): Promise<{ sealed: string | null; sub: WebPushSubscription | null }> {
    const sealed = await this.kv.get(this.devKey(deviceId));
    return { sealed, sub: sealed ? this.open(deviceId, sealed) : null };
  }

  private open(deviceId: string, sealed: string): WebPushSubscription | null {
    const ring = this.keys();
    let plain: string;
    try {
      plain = decrypt(sealed, ring.current, this.aad(deviceId));
    } catch (err) {
      if (!ring.previous) {
        console.error(`[webpush] subscription for ${deviceId} could not be decrypted; the browser must turn alerts on again`, (err as Error)?.message);
        return null;
      }
      try {
        plain = decrypt(sealed, ring.previous, this.aad(deviceId));
      } catch (err2) {
        console.error(`[webpush] subscription for ${deviceId} could not be decrypted; the browser must turn alerts on again`, (err2 as Error)?.message);
        return null;
      }
    }
    try {
      const parsed = WebPushSubscriptionSchema.safeParse(JSON.parse(plain));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /** Store `sub` on `deviceId`, taking it away from any other device that held the same endpoint. */
  async set(deviceId: string, sub: WebPushSubscription): Promise<void> {
    const clean = WebPushSubscriptionSchema.parse(sub);
    const holder = await this.kv.get(this.epKey(clean.endpoint));
    if (holder && holder !== deviceId) await this.kv.del(this.devKey(holder));
    const previous = await this.get(deviceId);
    if (previous && previous.endpoint !== clean.endpoint) {
      const prevHolder = await this.kv.get(this.epKey(previous.endpoint));
      if (prevHolder === deviceId) await this.kv.del(this.epKey(previous.endpoint));
    }
    await this.kv.set(this.devKey(deviceId), encrypt(JSON.stringify(clean), this.keys().current, this.aad(deviceId)));
    await this.kv.set(this.epKey(clean.endpoint), deviceId);
    await this.kv.del(this.goneKey(deviceId));
  }

  /**
   * The browser rotated its subscription (`pushsubscriptionchange`): store `sub` only if `deviceId`
   * still holds `oldEndpoint`, or holds nothing because the push service reported exactly that
   * endpoint gone. Anything else (alerts turned off, signed out and back in, a newer subscription
   * from a tap, an unreadable record) returns false and stores nothing.
   */
  async replace(deviceId: string, oldEndpoint: string, sub: WebPushSubscription): Promise<boolean> {
    const { sealed, sub: current } = await this.read(deviceId);
    // Already holds the new endpoint (a replayed event, or the page's tap got there first): a refresh.
    if (current && current.endpoint === sub.endpoint) {
      await this.set(deviceId, sub);
      return true;
    }
    let allowed: boolean;
    if (current) allowed = current.endpoint === oldEndpoint;
    else allowed = sealed === null && (await this.kv.get(this.goneKey(deviceId))) === sha256(oldEndpoint);
    if (!allowed) return false;
    // Re-check right before writing, so a turn-off, a tap or a send's clear that landed meanwhile wins.
    // (Not atomic: the KV has no compare-and-set; this narrows the window to the next write.)
    if ((await this.kv.get(this.devKey(deviceId))) !== sealed) return false;
    if (!current && (await this.kv.get(this.goneKey(deviceId))) !== sha256(oldEndpoint)) return false;
    await this.set(deviceId, sub);
    return true;
  }

  /** Forget this device's subscription (revoked device, or the browser turned alerts off). */
  async clear(deviceId: string): Promise<void> {
    const sub = await this.get(deviceId);
    await this.kv.del(this.devKey(deviceId));
    await this.kv.del(this.goneKey(deviceId));
    if (sub && (await this.kv.get(this.epKey(sub.endpoint))) === deviceId) await this.kv.del(this.epKey(sub.endpoint));
  }

  /**
   * The push service said this subscription is gone (404/410), or it is no longer on the allowlist.
   * Clears it only while `deviceId` still holds exactly this record, so a fresh subscription
   * registered meanwhile (a tap, or a rotation) is kept. For `gone` only (`tombstone: true`), it
   * leaves the hash of the endpoint so the browser's `pushsubscriptionchange` can replace it.
   */
  async clearIfEndpoint(deviceId: string, endpoint: string, opts: { tombstone?: boolean } = {}): Promise<boolean> {
    const { sealed, sub } = await this.read(deviceId);
    if (!sub || sub.endpoint !== endpoint) return false;
    if ((await this.kv.get(this.devKey(deviceId))) !== sealed) return false;
    await this.clear(deviceId);
    if (opts.tombstone) await this.kv.set(this.goneKey(deviceId), sha256(endpoint), { exSeconds: GONE_TTL_SECONDS });
    return true;
  }

  async backingOff(endpoint: string): Promise<boolean> {
    return (await this.kv.get(this.backoffKey(endpoint))) !== null;
  }

  async backOff(endpoint: string, seconds: number): Promise<void> {
    await this.kv.set(this.backoffKey(endpoint), "1", { exSeconds: seconds });
  }
}
