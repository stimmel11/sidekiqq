import { z } from "zod";
import type { KV } from "../kv";
import { sha256 } from "../crypto";
import { globalKey, isTenantId } from "./keys";

/**
 * One provider account per tenant (docs/WEBAPP.md §3.1, §3.4; accounts slice A3-ii).
 *
 *   g:ident:gmail:<sha256(sub)> → { tenantId }
 *
 * A Google account (by its stable `sub`, never its email: emails change) may be connected to one
 * tenant only, so a customer can't attach someone else's mailbox through a browser that is still
 * signed in to it. The connect callback claims the entry before it saves the credential; a
 * disconnect, or a reconnect with a different account, releases the old one.
 *
 * - An entry naming another tenant refuses the connect. It is never taken over here: a tenant that
 *   is deleted drops its entries (account deletion, A7), and a tenant that disconnects releases it.
 * - An unreadable entry refuses too (fail closed) and is logged: it might hide another tenant's claim.
 * - The stored connection keeps only the hash (`StoredConnection.accountId`), never the raw `sub`.
 */

export type ConnectedAccountProvider = "gmail";

const EntrySchema = z.object({ tenantId: z.string().refine(isTenantId, "invalid tenant id") });

const HASH_RE = /^[0-9a-f]{64}$/;

/** The stored, hashed form of a provider subject. */
export function accountIdFor(subject: string): string {
  if (!subject) throw new Error("empty provider subject");
  return sha256(subject);
}

export function isAccountId(x: unknown): x is string {
  return typeof x === "string" && HASH_RE.test(x);
}

export type ClaimResult = { kind: "claimed"; fresh: boolean } | { kind: "taken" };

export class ConnectedAccountIndex {
  constructor(
    private readonly kv: KV,
    private readonly provider: ConnectedAccountProvider,
  ) {}

  private key(accountId: string): string {
    if (!isAccountId(accountId)) throw new Error("invalid account id");
    return globalKey("ident", this.provider, accountId);
  }

  private async read(accountId: string): Promise<{ tenantId: string } | "unreadable" | null> {
    const raw = await this.kv.get(this.key(accountId));
    if (raw === null) return null;
    try {
      const parsed = EntrySchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    } catch {
      // fall through
    }
    console.error(`[accounts] unreadable global ident:${this.provider} entry`);
    return "unreadable";
  }

  /** The tenant that holds the account, or null when no readable entry exists. */
  async holder(accountId: string): Promise<string | null> {
    const e = await this.read(accountId);
    return e && e !== "unreadable" ? e.tenantId : null;
  }

  /**
   * Claims the account for `tenantId`. `fresh` is true when this call wrote the entry (so a caller
   * that then fails to save can release it); a tenant that already held it gets `fresh: false`.
   */
  async claim(accountId: string, tenantId: string): Promise<ClaimResult> {
    if (!isTenantId(tenantId)) throw new Error("invalid tenant id");
    const value = JSON.stringify(EntrySchema.parse({ tenantId }));
    if (await this.kv.set(this.key(accountId), value, { nx: true })) return { kind: "claimed", fresh: true };
    const existing = await this.read(accountId);
    if (existing === null) {
      // Released between the two calls: try once more.
      if (await this.kv.set(this.key(accountId), value, { nx: true })) return { kind: "claimed", fresh: true };
      const again = await this.read(accountId);
      return again !== null && again !== "unreadable" && again.tenantId === tenantId ? { kind: "claimed", fresh: false } : { kind: "taken" };
    }
    if (existing === "unreadable") return { kind: "taken" };
    return existing.tenantId === tenantId ? { kind: "claimed", fresh: false } : { kind: "taken" };
  }

  /** Drops the entry only if it still names `tenantId`; another tenant's claim is never touched. */
  async release(accountId: string, tenantId: string): Promise<void> {
    const existing = await this.read(accountId);
    if (existing === null || existing === "unreadable" || existing.tenantId !== tenantId) return;
    await this.kv.del(this.key(accountId));
  }
}
