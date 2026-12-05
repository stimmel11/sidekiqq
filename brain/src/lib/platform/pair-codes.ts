import { randomInt } from "node:crypto";
import { z } from "zod";
import type { KV } from "../kv";
import { sha256 } from "../crypto";
import { globalKey, isTenantId } from "./keys";

/**
 * Global pairing codes (docs/WEBAPP.md §3.1, slice A2-ii).
 *
 *   g:pair:<sha256(code)>      → { tenantId, label }, TTL, single use (GETDEL)
 *   g:rl:pair:<sha256(ip)>     → attempt counter per IP (15 min window)
 *
 * `POST /api/devices/pair` is unauthenticated, so the code itself must say which tenant the new
 * device joins. The code is never stored in the clear. An entry only names a tenant: the pair
 * route still loads that tenant's record and refuses one that is missing or not `active`
 * (lib/pairing.ts), so a stale or forged entry can't create a device anywhere.
 *
 * Six digits are shared by every tenant. Codes live 10 minutes by default and SET NX retries a
 * clash, so this is fine for now; a longer code comes with A3's session pair-code if needed.
 * Each issuer also skips digits live in the other store (global vs. the owner's legacy key). The
 * check and the write are two steps, so two issuers racing on the same random digits in the same
 * moment could still clash; with 10^6 codes and minted codes this rare, that is accepted.
 *
 * There is no tenant → codes index. Account deletion (A7) doesn't need one: a code whose tenant
 * is missing or not `active` pairs nothing, and every code expires within its TTL.
 */

const EntrySchema = z.object({
  tenantId: z.string().refine(isTenantId, "invalid tenant id"),
  label: z.string().max(64).nullable(),
});
export type PairCodeEntry = z.infer<typeof EntrySchema>;

const CODE_RE = /^\d{6}$/;

/** Random 6-digit codes. An object so tests can force a clash (vi.spyOn(pairCodes, "next")). */
export const pairCodes = {
  next(): string {
    return randomInt(0, 1_000_000).toString().padStart(6, "0");
  },
};

/** True when a code is already live in another store (the legacy owner key), so it must not be reused. */
export type CodeTaken = (code: string) => Promise<boolean>;

export class PairCodeIndex {
  constructor(private readonly kv: KV, private readonly clock: () => Date = () => new Date()) {}

  private key(code: string): string {
    return globalKey("pair", sha256(code));
  }

  /** True when a live global code has these digits. */
  async has(code: string): Promise<boolean> {
    return CODE_RE.test(code) && (await this.kv.get(this.key(code))) !== null;
  }

  /**
   * Mints a one-time code for this tenant. `takenElsewhere` skips digits that are live in the
   * legacy owner store, so a global and a legacy code never share digits (the pair route reads
   * the global one first). Throws if five random codes in a row are taken.
   */
  async issue(tenantId: string, ttlSeconds: number, label?: string, takenElsewhere?: CodeTaken): Promise<{ code: string; expiresAt: string }> {
    const value = JSON.stringify(EntrySchema.parse({ tenantId, label: label ?? null }));
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = pairCodes.next();
      if (takenElsewhere && (await takenElsewhere(code))) continue;
      const ok = await this.kv.set(this.key(code), value, { nx: true, exSeconds: ttlSeconds });
      if (ok) return { code, expiresAt: new Date(this.clock().getTime() + ttlSeconds * 1000).toISOString() };
    }
    throw new Error("Could not allocate a unique pairing code");
  }

  /**
   * The entry for a code, or null. The code is destroyed either way (GETDEL), including when its
   * entry is unreadable: an unreadable entry never pairs anything.
   */
  async consume(code: string): Promise<PairCodeEntry | null> {
    if (!CODE_RE.test(code)) return null;
    const raw = await this.kv.getdel(this.key(code));
    if (raw === null) return null;
    try {
      const parsed = EntrySchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    } catch {
      // fall through
    }
    console.error("[pair] unreadable global pairing-code entry");
    return null;
  }

  /** Brute-force guard for the unauthenticated pair route: the attempt count in the current window. */
  async recordAttempt(ip: string, windowSeconds = 15 * 60): Promise<number> {
    return this.kv.incrWithTtl(globalKey("rl", "pair", sha256(ip)), windowSeconds);
  }
}
