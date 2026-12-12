import type { Deps } from "../deps";
import { optional } from "../env";
import { isCustomerTenantPrefix } from "../platform/keys";

/**
 * The brain-wide "only this mailbox" settings (`GOOGLE_ALLOWED_EMAIL`, `MICROSOFT_ALLOWED_EMAIL`)
 * are the owner's guard against connecting the wrong account. They apply to the owner tenant only
 * (docs/WEBAPP.md §3.4, accounts A3): a customer tenant connects its own mailbox, so applying the
 * owner's address there would answer every customer connect with `wrong_account`.
 *
 * Fails toward applying the allowlist: a refused connect is safe, an unguarded owner connect is not.
 * So the allowlist is skipped only when the tenant is provably a customer: it has an id, it sits on
 * a customer-shaped prefix (`${root}:t:<id>`), and the platform names a different tenant as owner.
 * The legacy owner scope (id null) and the owner tenant (on any prefix) always get it, and so does
 * any tenant while the owner id can't be read.
 */
export type AllowedEmailSetting = "GOOGLE_ALLOWED_EMAIL" | "MICROSOFT_ALLOWED_EMAIL";

export async function allowedEmailFor(deps: Deps, setting: AllowedEmailSetting): Promise<string | undefined> {
  const allowed = optional(setting)?.trim();
  if (!allowed) return undefined;
  return (await isProvablyCustomer(deps)) ? undefined : allowed;
}

async function isProvablyCustomer(deps: Deps): Promise<boolean> {
  const { id, prefix } = deps.tenant;
  if (!id || !isCustomerTenantPrefix(prefix)) return false;
  try {
    const ownerId = await deps.tenants.ownerTenantId();
    return ownerId !== null && ownerId !== id;
  } catch (err) {
    console.error("[connect] could not read the owner tenant id; applying the account allowlist", (err as Error)?.name);
    return false;
  }
}

/** True when `account` matches `allowed` (case-insensitive, surrounding spaces ignored). */
export function isAllowedAccount(account: string | undefined, allowed: string): boolean {
  return account !== undefined && account.trim().toLowerCase() === allowed.trim().toLowerCase();
}
