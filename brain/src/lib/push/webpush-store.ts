import type { KV } from "../kv";
import { decrypt, encrypt, sha256 } from "../crypto";
import { WebPushSubscriptionSchema, type WebPushSubscription } from "../models";
import type { KeyRing } from "../connectors/store";
import { isSelf, mayDeliverTo, PushTargetIndex, type PushTargetEntry, type PushTargetScope } from "../platform/push-targets";

/**
 * Web Push subscriptions, one per `web` device (docs/WEBAPP.md §5).
 *
 *  - `<prefix>:webpush:dev:<deviceId>` holds the subscription (endpoint + keys) sealed with
 *    AES-256-GCM under TOKEN_ENCRYPTION_KEY, bound to the device id by the AAD. The endpoint is a
 *    capability URL and `keys.auth` is a secret, so neither sits in KV in the clear. (Accounts
 *    slice A4 moves this to the tenant DEK.)
 *  - `<prefix>:webpush:ep:<sha256(endpoint)>` → deviceId, so one browser subscription belongs to one
 *    device in this prefix: registering it on device B clears it from device A.
 *  - `g:push:<sha256(endpoint)>` → { tenantId, deviceId } (accounts A2-iv, `lib/platform/push-targets.ts`)
 *    does the same across tenants when the store has a scope: registering takes the endpoint off
 *    the device that held it in any tenant, and `mayDeliver` refuses a send to an endpoint another
 *    device has claimed since. The per-prefix index is still written (rollback-safe).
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
  private readonly index: PushTargetIndex;
  constructor(
    private readonly kv: KV,
    private readonly prefix: string,
    private readonly keys: () => KeyRing,
    /** Keeps the global `g:push` index; without it (tests, release helpers) only this prefix is touched. */
    private readonly scope: PushTargetScope | null = null,
  ) {
    this.index = new PushTargetIndex(kv, "push");
  }

  /** The same store (prefix, keys) keeping the global index for `scope`. */
  withScope(scope: PushTargetScope): WebPushStore {
    return new WebPushStore(this.kv, this.prefix, this.keys, scope);
  }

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

  /** Store `sub` on `deviceId`, taking it away from any other device (in any tenant) that held the same endpoint. */
  async set(deviceId: string, sub: WebPushSubscription): Promise<void> {
    const clean = WebPushSubscriptionSchema.parse(sub);
    // Claim globally first: if that fails, nothing is stored here and the caller sees the error.
    await this.claim(deviceId, clean.endpoint);
    const holder = await this.kv.get(this.epKey(clean.endpoint));
    if (holder && holder !== deviceId) await this.kv.del(this.devKey(holder));
    const previous = await this.get(deviceId);
    if (previous && previous.endpoint !== clean.endpoint) {
      const prevHolder = await this.kv.get(this.epKey(previous.endpoint));
      if (prevHolder === deviceId) await this.kv.del(this.epKey(previous.endpoint));
      if (this.scope) await this.index.delIfMatches(previous.endpoint, { deviceId, tenantId: this.scope.tenantId });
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
    if (sub && this.scope) await this.index.delIfMatches(sub.endpoint, { deviceId, tenantId: this.scope.tenantId });
  }

  /**
   * Points the global entry for `endpoint` at this device, first taking the endpoint off whichever
   * device held it (any tenant). With no tenant id (legacy owner scope, owner record unreadable) it
   * can't write a claim: it releases the holder and deletes that entry only if the release worked.
   */
  private async claim(deviceId: string, endpoint: string): Promise<void> {
    const scope = this.scope;
    if (!scope) return;
    const entry = await this.index.get(endpoint);
    const foreign = entry !== null && !isSelf(entry, deviceId, scope.tenantId);
    const released = foreign ? await this.releaseOn(entry, endpoint) : true;
    if (scope.tenantId) await this.index.put(endpoint, { tenantId: scope.tenantId, deviceId });
    // No tenant id: drop a foreign claim only once its holder no longer has the endpoint; if the
    // release failed, keep it, so the holder's sends stay refused (this device is refused too
    // until it registers again with a tenant id).
    else if (foreign && released) await this.index.delIfMatches(endpoint, entry);
  }

  /**
   * Clears `endpoint` from the device the entry names, under that tenant's prefix, only while that
   * device still holds exactly this endpoint. Best effort (returns false on failure): `mayDeliver` on that
   * tenant's next send still refuses the endpoint while the entry names someone else.
   */
  private async releaseOn(entry: PushTargetEntry, endpoint: string): Promise<boolean> {
    try {
      const prefix = await this.scope!.prefixOf(entry.tenantId);
      // Unknown tenant: there is no device left to receive anything.
      if (!prefix) return true;
      await new WebPushStore(this.kv, prefix, this.keys).clearIfEndpoint(entry.deviceId, endpoint);
      return true;
    } catch (err) {
      console.warn("[webpush] could not release a subscription from its previous device; delivery checks still refuse it", (err as Error)?.message);
      return false;
    }
  }

  /**
   * May `deviceId` be sent alerts on `endpoint`? False once another device (in any tenant) has
   * registered the same endpoint. True when nobody has claimed it (registered before A2-iv).
   */
  async mayDeliver(deviceId: string, endpoint: string): Promise<boolean> {
    if (!this.scope) return true;
    return mayDeliverTo(await this.index.get(endpoint), deviceId, this.scope.tenantId);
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
