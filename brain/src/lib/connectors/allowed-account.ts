import type { Deps } from "../deps";
import { optional } from "../env";
import { isCustomerTenantPrefix } from "../platform/keys";

/**
 * The brain-wide "only this mailbox" settings (`GOOGLE_ALLOWED_EMAIL`, `MICROSOFT_ALLOWED_EMAIL`)
 * are the owner's guard against connecting the wrong account. They apply to the owner tenant only
 * (docs/WEBAPP.md §3.4, accounts A3-i): a customer tenant connects its own mailbox, so applying the
 * owner's address there would answer every customer connect with `wrong_account`.
 *
 * - `owner`: the legacy owner scope (id null) or any tenant on the legacy prefix, and the tenant
 *   `g:owner` names (on any prefix). The allowlist applies.
 * - `none`: no allowlist is set, or the tenant is provably a customer (has an id, sits on a
 *   `${root}:t:<id>` prefix, and `g:owner` names a different tenant).
 * - `unsure`: a customer-shaped tenant while `g:owner` is missing or unreadable. The caller must
 *   refuse the connect (`failed`) without naming the owner's address to that tenant.
 */
export type AllowedEmailSetting = "GOOGLE_ALLOWED_EMAIL" | "MICROSOFT_ALLOWED_EMAIL";
export type AccountAllowlist = { kind: "none" } | { kind: "owner"; allowed: string } | { kind: "unsure" };

export async function accountAllowlist(deps: Deps, setting: AllowedEmailSetting): Promise<AccountAllowlist> {
  const allowed = optional(setting)?.trim();
  if (!allowed) return { kind: "none" };
  const { id, prefix } = deps.tenant;
  if (!isCustomerTenantPrefix(prefix)) return { kind: "owner", allowed };
  if (!id) return { kind: "unsure" };
  let ownerId: string | null;
  try {
    ownerId = await deps.tenants.ownerTenantId();
  } catch (err) {
    console.error("[connect] could not read the owner tenant id; refusing the connect", (err as Error)?.name);
    return { kind: "unsure" };
  }
  if (ownerId === null) {
    console.error("[connect] no owner tenant record (g:owner); refusing a tenant connect while an account allowlist is set");
    return { kind: "unsure" };
  }
  return ownerId === id ? { kind: "owner", allowed } : { kind: "none" };
}

/** True when `account` matches `allowed` (case-insensitive, surrounding spaces ignored). */
export function isAllowedAccount(account: string | undefined, allowed: string): boolean {
  return account !== undefined && account.trim().toLowerCase() === allowed.trim().toLowerCase();
}
