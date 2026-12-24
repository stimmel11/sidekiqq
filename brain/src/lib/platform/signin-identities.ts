import { z } from "zod";
import type { KV } from "../kv";
import { globalKey, isTenantId } from "./keys";
import { isAccountId } from "./connected-accounts";

/**
 * Google sign-in identities (docs/WEBAPP.md §3.3; accounts A3, Google sign-in slice 1).
 *
 *   g:ident:google:<sha256(sub)>          → { tenantId, at }             which tenant this Google account signs in to
 *   <tenant prefix>:settings:signin:google → { accountId, email, linkedAt } the tenant's own view, for the Account screen
 *
 * Separate from the Gmail connector's `g:ident:gmail:` claims (lib/platform/connected-accounts.ts):
 * signing in never connects a mailbox, and connecting a mailbox never lets anyone sign in.
 *
 * The global entry decides who a Google account signs in as; the tenant record is the tenant's own
 * copy. Sign-in requires both to agree, so a half-finished unlink (entry deleted first, then the
 * record) never leaves a working sign-in behind. Only hashes of the Google `sub` are stored.
 */

const EntrySchema = z.object({
  tenantId: z.string().refine(isTenantId, "invalid tenant id"),
  at: z.number().int().nonnegative(),
});

const LinkSchema = z.object({
  accountId: z.string().refine(isAccountId, "invalid account id"),
  email: z.string().max(320),
  linkedAt: z.iso.datetime(),
});
export type SignInLink = z.infer<typeof LinkSchema>;

export type IdentityLookup = { tenantId: string } | null | "unreadable";
export type IdentityClaim = "claimed" | "already" | "taken" | "unreadable";

export class SignInIdentityIndex {
  constructor(
    private readonly kv: KV,
    private readonly now: () => number = Date.now,
  ) {}

  private key(accountId: string): string {
    if (!isAccountId(accountId)) throw new Error("invalid account id");
    return globalKey("ident", "google", accountId);
  }

  async lookup(accountId: string): Promise<IdentityLookup> {
    const raw = await this.kv.get(this.key(accountId));
    if (raw === null) return null;
    try {
      const parsed = EntrySchema.safeParse(JSON.parse(raw));
      if (parsed.success) return { tenantId: parsed.data.tenantId };
    } catch {
      // fall through
    }
    console.error("[signin] unreadable global ident:google entry");
    return "unreadable";
  }

  /** SET NX. `already` when this tenant holds it; `taken` when another tenant does; `unreadable` refuses too. */
  async claim(accountId: string, tenantId: string): Promise<IdentityClaim> {
    if (!isTenantId(tenantId)) throw new Error("invalid tenant id");
    const created = await this.kv.set(this.key(accountId), JSON.stringify({ tenantId, at: this.now() }), { nx: true });
    if (created) return "claimed";
    const current = await this.lookup(accountId);
    if (current === "unreadable") return "unreadable";
    if (current === null) return "unreadable"; // vanished between the two calls: let the person retry
    return current.tenantId === tenantId ? "already" : "taken";
  }

  /**
   * Deletes the entry only while it still names this tenant. `released` also when there was none;
   * `not_ours` when another tenant holds it (left alone); `unreadable` leaves it in place.
   */
  async release(accountId: string, tenantId: string): Promise<"released" | "not_ours" | "unreadable"> {
    const current = await this.lookup(accountId);
    if (current === null) return "released";
    if (current === "unreadable") return "unreadable";
    if (current.tenantId !== tenantId) return "not_ours";
    await this.kv.del(this.key(accountId));
    return "released";
  }
}

/** The tenant's own record of its linked Google sign-in. */
export class SignInLinkStore {
  constructor(
    private readonly kv: KV,
    private readonly prefix: string,
  ) {}

  private key(): string {
    return `${this.prefix}:settings:signin:google`;
  }

  /** Null when nothing is linked. Throws when the record is unreadable (callers fail closed). */
  async get(): Promise<SignInLink | null> {
    const raw = await this.kv.get(this.key());
    if (raw === null) return null;
    const parsed = LinkSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) throw new Error("unreadable sign-in link record");
    return parsed.data;
  }

  async set(link: SignInLink): Promise<void> {
    await this.kv.set(this.key(), JSON.stringify(LinkSchema.parse(link)));
  }

  async clear(): Promise<void> {
    await this.kv.del(this.key());
  }
}
