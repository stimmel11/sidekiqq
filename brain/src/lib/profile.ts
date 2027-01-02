import { config } from "./env";
import type { KV } from "./kv";
import { isCustomerTenantPrefix } from "./platform/keys";

/**
 * Per-tenant profile (docs/WEBAPP.md §3.1, accounts A3): the account holder's name and time zone.
 *
 *  - `<prefix>:settings:profile` holds `{ name?, timezone?, updatedAt }` for the tenant.
 *  - Defaults when a field isn't stored:
 *      owner tenant    → `OWNER_NAME` / `OWNER_TIMEZONE` (so the owner sees no change);
 *      customer tenant → no name, `UTC`. A customer never gets the owner's env values, and when it
 *                        can't be proven that a tenant is the owner, it gets the customer defaults.
 *
 * The name goes into the system prompt (`{{OWNER_NAME}}` in prompts/operating-system.md and the
 * runtime context), so it is restricted to letters, spaces and `. , ' ’ -` (no braces, newlines or
 * markup, no newlines or control characters) and 60 characters. The time zone must be an IANA name the runtime knows.
 */

export interface TenantProfile {
  /** null = not set (customer that hasn't given a name yet). */
  name: string | null;
  /** IANA time zone, e.g. "America/Denver". */
  timezone: string;
}

export type ProfileDefaultsKind = "owner" | "customer";

export const CUSTOMER_DEFAULT_TIMEZONE = "UTC";
export const PROFILE_NAME_MAX = 60;

const NAME_RE = /^\p{L}[\p{L}\p{M} .,'’-]*$/u;
const TZ_SHAPE = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/;

export class ProfileInputError extends Error {
  constructor(
    message: string,
    readonly field: "name" | "timezone",
  ) {
    super(message);
    this.name = "ProfileInputError";
  }
}

/** A cleaned display name, or null when it isn't acceptable. Whitespace runs collapse to one space. */
export function normalizeProfileName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  // Newlines, tabs and other whitespace/control characters are refused, not folded: a name never spans lines.
  if (/[^\S ]|[\p{Cc}\p{Cf}]/u.test(v)) return null;
  const s = v.normalize("NFC").replace(/ +/g, " ").trim();
  if (!s || [...s].length > PROFILE_NAME_MAX || !NAME_RE.test(s)) return null;
  return s;
}

/** The runtime's canonical spelling of an IANA time zone, or null when it isn't one. */
export function normalizeTimeZone(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v; // exact: no trimming, so stray whitespace or newlines are refused
  if (!s || s.length > 64 || !TZ_SHAPE.test(s)) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: s }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

let warnedEnv = false;

/** The env-wide owner values, checked like stored ones (a bad env value falls back to the built-in default, logged once). */
export function ownerProfileDefaults(): TenantProfile {
  const name = normalizeProfileName(config.ownerName());
  const timezone = normalizeTimeZone(config.ownerTimezone());
  if ((!name || !timezone) && !warnedEnv) {
    warnedEnv = true;
    console.warn(`[profile] ${!name ? "OWNER_NAME" : "OWNER_TIMEZONE"} is not usable (names: letters, spaces, . , ' -; zones: IANA); using the built-in default`);
  }
  return { name: name ?? "Stimmel", timezone: timezone ?? "America/Denver" };
}

/** What the model writes as `who` for the account holder when the profile has no name. */
export const UNNAMED_OWN_WHO = "owner";

/**
 * Whether a commitment's `who` is the account holder: the profile name as a whole word
 * (case-insensitive, so "Dana Kim (ACME call)" counts but "Al" doesn't match "Alice"), or exactly
 * `owner` when no name is set.
 */
export function isOwnWho(who: string, name: string | null): boolean {
  const w = who.trim().toLowerCase();
  if (name === null) return w === UNNAMED_OWN_WHO;
  const n = name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}\\p{M}])${n}($|[^\\p{L}\\p{M}])`, "u").test(w);
}

export function customerProfileDefaults(): TenantProfile {
  return { name: null, timezone: CUSTOMER_DEFAULT_TIMEZONE };
}

/**
 * Which defaults a tenant gets. Anything that isn't a customer-shaped prefix (the legacy owner
 * prefix, test prefixes) is the owner. A customer-shaped prefix is the owner only when `g:owner`
 * names this tenant (the owner moved off the legacy prefix, §3.2); unreadable = customer.
 */
export function profileDefaultsKind(
  tenant: { id: string | null; prefix: string },
  ownerTenantId: () => Promise<string | null>,
): () => Promise<ProfileDefaultsKind> {
  if (!isCustomerTenantPrefix(tenant.prefix)) return async () => "owner";
  return async () => {
    if (!tenant.id) return "customer";
    try {
      return (await ownerTenantId()) === tenant.id ? "owner" : "customer";
    } catch (err) {
      console.warn("[profile] owner tenant unreadable; using customer defaults", (err as Error)?.message);
      return "customer";
    }
  };
}

export class ProfileStore {
  constructor(
    private readonly kv: KV,
    private readonly prefix: string,
    private readonly defaultsKind: () => Promise<ProfileDefaultsKind>,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  private key() {
    return `${this.prefix}:settings:profile`;
  }

  private async defaults(): Promise<TenantProfile> {
    return (await this.defaultsKind()) === "owner" ? ownerProfileDefaults() : customerProfileDefaults();
  }

  /**
   * Whether this tenant gets the owner's env-wide settings (e.g. `TRANSCRIBE_VOCABULARY`). Never
   * throws: anything unreadable is "customer", so the owner's values never leak to a customer.
   */
  async kind(): Promise<ProfileDefaultsKind> {
    try {
      return (await this.defaultsKind()) === "owner" ? "owner" : "customer";
    } catch {
      return "customer";
    }
  }

  /** The stored fields only (each re-validated; a bad field reads as unset). Throws when KV fails. */
  async stored(): Promise<Partial<TenantProfile>> {
    const raw = await this.kv.get(this.key());
    if (raw === null) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      console.warn("[profile] stored profile unreadable; using defaults");
      return {};
    }
    const o = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
    const out: Partial<TenantProfile> = {};
    const name = normalizeProfileName(o.name);
    if (name) out.name = name;
    const tz = normalizeTimeZone(o.timezone);
    if (tz) out.timezone = tz;
    return out;
  }

  /** Stored values over the tenant's defaults. Throws when KV fails. */
  async get(): Promise<TenantProfile> {
    const [stored, defaults] = await Promise.all([this.stored(), this.defaults()]);
    return { ...defaults, ...stored };
  }

  /**
   * Best effort for request paths (/api/ask): a KV failure gives the tenant's defaults instead of
   * failing the request. Never the owner's values for a tenant that isn't provably the owner.
   */
  async resolve(): Promise<TenantProfile> {
    try {
      return await this.get();
    } catch (err) {
      console.warn("[profile] profile unreadable; using defaults", (err as Error)?.message);
      return this.defaults().catch(() => customerProfileDefaults());
    }
  }

  /**
   * `resolve()` plus which defaults applied, from one owner check (so a caller that also needs the
   * kind doesn't read `g:owner` twice and can't get two different answers). Never throws.
   */
  async resolveWithKind(): Promise<{ kind: ProfileDefaultsKind; profile: TenantProfile }> {
    const kind = await this.kind();
    const defaults = kind === "owner" ? ownerProfileDefaults() : customerProfileDefaults();
    try {
      return { kind, profile: { ...defaults, ...(await this.stored()) } };
    } catch (err) {
      console.warn("[profile] profile unreadable; using defaults", (err as Error)?.message);
      return { kind, profile: defaults };
    }
  }

  /**
   * Sets the given fields (others keep their stored value). Throws ProfileInputError for a bad value,
   * before anything is written. The dashboard Account screen calls it (lib/dashboard/account.ts); customer sign-up seeds a new tenant with it (lib/dashboard/google-signin.ts).
   */
  async set(patch: { name?: unknown; timezone?: unknown }): Promise<TenantProfile> {
    const next: Partial<TenantProfile> = {};
    if (patch.name !== undefined) {
      const name = normalizeProfileName(patch.name);
      if (!name) throw new ProfileInputError(`name must be 1–${PROFILE_NAME_MAX} letters, spaces or . , ' -`, "name");
      next.name = name;
    }
    if (patch.timezone !== undefined) {
      const tz = normalizeTimeZone(patch.timezone);
      if (!tz) throw new ProfileInputError("timezone must be an IANA time zone, e.g. America/Denver", "timezone");
      next.timezone = tz;
    }
    const merged = { ...(await this.stored()), ...next };
    await this.kv.set(this.key(), JSON.stringify({ ...merged, updatedAt: this.clock().toISOString() }));
    return { ...(await this.defaults()), ...merged };
  }
}
