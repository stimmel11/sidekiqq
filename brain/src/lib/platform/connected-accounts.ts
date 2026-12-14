import { z } from "zod";
import type { KV } from "../kv";
import { sha256 } from "../crypto";
import { globalKey, isTenantId } from "./keys";

/**
 * One provider account per tenant (docs/WEBAPP.md §3.1, §3.4; accounts slices A3-ii, A3-iii).
 *
 *   g:ident:gmail:<sha256(sub)>      → { tenantId, at }   Google, by the ID token's `sub`
 *   g:ident:microsoft:<sha256(id)>   → { tenantId, at }   Microsoft, by Graph `/me` `id`
 *
 * A provider account (by its stable id, never its email: emails change) may be connected to one
 * tenant only, so a customer can't attach someone else's mailbox through a browser that is still
 * signed in to it. The connect callback claims the entry before it saves the credential; a
 * disconnect, or a reconnect with a different account, releases the old one.
 *
 * - An entry naming another tenant refuses the connect, unless that tenant has really lost the
 *   account (`takeOverIfOrphaned`): it is gone or `deleting`, or its stored Google connection no
 *   longer names this account, and the claim is older than `ORPHAN_MIN_AGE_MS` (so a callback
 *   between its claim and its save is never robbed).
 * - An unreadable entry refuses too (fail closed) and is logged: it might hide another tenant's claim.
 * - The stored connection keeps only the hash (`StoredConnection.accountId`), never the raw `sub`.
 */

export const CONNECTED_ACCOUNT_PROVIDERS = ["gmail", "microsoft"] as const;
export type ConnectedAccountProvider = (typeof CONNECTED_ACCOUNT_PROVIDERS)[number];

/** Which index a connector's accounts are claimed in. Connectors not listed don't claim. */
const PROVIDER_OF_CONNECTOR: Readonly<Record<string, ConnectedAccountProvider>> = { google: "gmail", outlook: "microsoft" };

export function accountProviderFor(connectorId: string): ConnectedAccountProvider | null {
  return Object.prototype.hasOwnProperty.call(PROVIDER_OF_CONNECTOR, connectorId) ? (PROVIDER_OF_CONNECTOR[connectorId] ?? null) : null;
}

const EntrySchema = z.object({
  tenantId: z.string().refine(isTenantId, "invalid tenant id"),
  /** When the claim was written (ms). Absent = unknown (treated as old). */
  at: z.number().int().nonnegative().optional(),
});
export type ConnectedAccountEntry = z.infer<typeof EntrySchema>;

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
    readonly provider: ConnectedAccountProvider,
    private readonly now: () => number = Date.now,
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

  /** The entry for the account, or null when no readable entry exists. */
  async holder(accountId: string): Promise<ConnectedAccountEntry | null> {
    const e = await this.read(accountId);
    return e && e !== "unreadable" ? e : null;
  }

  /**
   * Claims the account for `tenantId`. `fresh` is true when this call wrote the entry (so a caller
   * that then fails to save can release it); a tenant that already held it gets `fresh: false`.
   */
  async claim(accountId: string, tenantId: string): Promise<ClaimResult> {
    if (!isTenantId(tenantId)) throw new Error("invalid tenant id");
    const value = JSON.stringify(EntrySchema.parse({ tenantId, at: this.now() }));
    if (await this.kv.set(this.key(accountId), value, { nx: true })) return { kind: "claimed", fresh: true };
    const existing = await this.read(accountId);
    if (existing === null) {
      // Released between the two calls: try once more.
      if (await this.kv.set(this.key(accountId), value, { nx: true })) return { kind: "claimed", fresh: true };
      const again = await this.read(accountId);
      return again !== null && again !== "unreadable" && again.tenantId === tenantId ? { kind: "claimed", fresh: false } : { kind: "taken" };
    }
    if (existing === "unreadable") return { kind: "taken" };
    if (existing.tenantId !== tenantId) return { kind: "taken" };
    // Our own claim: refresh `at`, so the orphan guard covers this callback's claim → save window too.
    await this.kv.set(this.key(accountId), value);
    return { kind: "claimed", fresh: false };
  }

  /** Drops the entry only if it still names `tenantId`; another tenant's claim is never touched. */
  async release(accountId: string, tenantId: string): Promise<void> {
    const existing = await this.read(accountId);
    if (existing === null || existing === "unreadable" || existing.tenantId !== tenantId) return;
    await this.kv.del(this.key(accountId));
  }
}

/** A claim younger than this is never taken over (covers a callback between its claim and its save). */
export const ORPHAN_MIN_AGE_MS = 10 * 60_000;

/**
 * Whether the holder still has the account. `lost`: the holder tenant is gone/`deleting`, or its
 * stored connection doesn't name this account (disconnected, switched, or unreadable).
 */
export type HolderCheck = (holderTenantId: string) => Promise<"holds" | "lost">;

/**
 * Called after a `taken` claim: if the holder has really lost the account (and the claim is old
 * enough), drops its entry and claims for `tenantId`. Any doubt (unreadable entry, a young claim,
 * a failing check) keeps the account taken.
 */
export async function takeOverIfOrphaned(index: ConnectedAccountIndex, accountId: string, tenantId: string, check: HolderCheck, nowMs: number): Promise<ClaimResult> {
  const entry = await index.holder(accountId);
  if (!entry || entry.tenantId === tenantId) return { kind: "taken" };
  if (entry.at !== undefined && nowMs - entry.at < ORPHAN_MIN_AGE_MS) return { kind: "taken" };
  if ((await check(entry.tenantId)) !== "lost") return { kind: "taken" };
  console.warn(`[accounts] taking over an orphaned ident:${index.provider} claim`);
  await index.release(accountId, entry.tenantId);
  return index.claim(accountId, tenantId);
}
