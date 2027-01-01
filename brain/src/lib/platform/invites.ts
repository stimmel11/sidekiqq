import { randomInt } from "node:crypto";
import { z } from "zod";
import type { KV } from "../kv";
import { sha256 } from "../crypto";
import { globalKey } from "./keys";

/**
 * Invite codes for invite-only sign-up (docs/WEBAPP.md §3.1, §3.3; accounts slice A3, invites).
 *
 *   g:invite:<sha256(code)>    → { createdAt, expiresAt, note }, TTL, single use (GETDEL)
 *   g:rl:invite:<sha256(ip)>   → redeem attempt counter per IP (INVITE_REDEEM_WINDOW_SECONDS)
 *
 * The note is owner-only bookkeeping about the invite ("for the beta group"), stored in clear in
 * a platform key: it must not hold a customer's personal data, and customers never see it.
 *
 * The owner mints a code (`POST /api/invites`) and gives it to a new customer. Google sign-up
 * (`lib/dashboard/google-signin.ts`, purpose `signup`) asks for it on the login page when
 * `SIGNUP_MODE` is `invite` (the default), keeps only its hash in the sign-in state, and consumes it
 * at the callback once the Google identity proves to have no tenant yet, before creating the tenant. A code names no tenant: it
 * only allows one new account to be created. It is never stored in the clear.
 *
 * Codes are 12 Crockford base32 characters (60 random bits), shown as `XXXX-XXXX-XXXX`. They are
 * typed by people, so `normalizeInviteCode` ignores case, spaces and dashes and reads O as 0 and
 * I/L as 1. With 60 bits and a per-IP redeem limit (INVITE_REDEEM_MAX_ATTEMPTS, enforced by the
 * sign-up start in lib/dashboard/google-signin.ts), guessing one is not practical.
 *
 * Consuming is single use and happens before the tenant is created. If creating the tenant then
 * fails, the code is gone and the owner mints another; a code is cheap, a reused one is not.
 * There is no listing: the owner keeps the code (and its note) when minting and can revoke it.
 */

/** Crockford base32: digits and letters without I, L, O, U. */
export const INVITE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const INVITE_CODE_LENGTH = 12;
export const INVITE_DEFAULT_TTL_DAYS = 7;
export const INVITE_MAX_TTL_DAYS = 30;
export const INVITE_NOTE_MAX = 64;
/** Redeem attempts allowed per IP per window; the sign-up start refuses past this. */
export const INVITE_REDEEM_MAX_ATTEMPTS = 10;
export const INVITE_REDEEM_WINDOW_SECONDS = 15 * 60;

const NORMALIZED_RE = new RegExp(`^[${INVITE_ALPHABET}]{${INVITE_CODE_LENGTH}}$`);

const EntrySchema = z.object({
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  note: z.string().max(INVITE_NOTE_MAX).nullable(),
});
export type InviteEntry = z.infer<typeof EntrySchema>;

export type SignupMode = "invite" | "open";

let warnedSignupMode = false;
/** Test hook: log an unknown SIGNUP_MODE again. */
export function resetSignupModeWarning(): void {
  warnedSignupMode = false;
}

/**
 * `SIGNUP_MODE`: `open` lets any verified Google identity create an account; anything else,
 * including unset or a typo, is `invite`. Fails closed so a bad value never opens sign-up.
 */
export function signupMode(env: Record<string, string | undefined> = process.env): SignupMode {
  const raw = env.SIGNUP_MODE?.trim().toLowerCase();
  if (raw === "open") return "open";
  if (raw && raw !== "invite" && !warnedSignupMode) {
    warnedSignupMode = true;
    console.error("[invites] unknown SIGNUP_MODE, using invite");
  }
  return "invite";
}

/**
 * The canonical 12-character form of a typed code, or null when it can't be one. Case, spaces and
 * dashes are ignored; O reads as 0 and I/L as 1 (Crockford). Input over 64 characters is refused.
 */
export function normalizeInviteCode(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 64) return null;
  const s = raw
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  return NORMALIZED_RE.test(s) ? s : null;
}

const HASH_RE = /^[0-9a-f]{64}$/;

/** sha256 of the normalized code (the value its key is built from), or null when it can't be a code. */
export function inviteHash(raw: unknown): string | null {
  const code = normalizeInviteCode(raw);
  return code ? sha256(code) : null;
}

/** `XXXX-XXXX-XXXX` for display. Expects a normalized code. */
export function formatInviteCode(code: string): string {
  return code.match(/.{1,4}/g)!.join("-");
}

/** Random invite codes. An object so tests can force a clash (vi.spyOn(inviteCodes, "next")). */
export const inviteCodes = {
  next(): string {
    let out = "";
    for (let i = 0; i < INVITE_CODE_LENGTH; i++) out += INVITE_ALPHABET[randomInt(0, INVITE_ALPHABET.length)];
    return out;
  },
};

export class InviteIndex {
  constructor(private readonly kv: KV, private readonly clock: () => Date = () => new Date()) {}

  private key(normalized: string): string {
    return globalKey("invite", sha256(normalized));
  }

  /**
   * Mints a single-use invite. `ttlDays` is clamped to 1..30 (whole days). Returns the code in
   * display form; only its hash is stored. Throws if five random codes in a row are taken.
   */
  async issue(opts: { ttlDays?: number; note?: string } = {}): Promise<{ code: string; expiresAt: string; ttlSeconds: number }> {
    const days = Math.min(INVITE_MAX_TTL_DAYS, Math.max(1, Math.floor(opts.ttlDays ?? INVITE_DEFAULT_TTL_DAYS)));
    const ttlSeconds = days * 24 * 60 * 60;
    const now = this.clock();
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
    const note = opts.note?.trim() ? opts.note.trim() : null;
    const value = JSON.stringify(EntrySchema.parse({ createdAt: now.toISOString(), expiresAt, note }));
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = inviteCodes.next();
      if (!NORMALIZED_RE.test(code)) continue;
      const ok = await this.kv.set(this.key(code), value, { nx: true, exSeconds: ttlSeconds });
      if (ok) return { code: formatInviteCode(code), expiresAt, ttlSeconds };
    }
    throw new Error("Could not allocate a unique invite code");
  }

  /** True when the code is live. Doesn't use it up. For a friendly check before sign-in only. */
  async isLive(raw: unknown): Promise<boolean> {
    const code = normalizeInviteCode(raw);
    if (!code) return false;
    return (await this.entry(await this.kv.get(this.key(code)))) !== null;
  }

  /**
   * Uses the code up and returns its entry, or null. The code is destroyed either way (GETDEL),
   * including when its entry is unreadable or past its `expiresAt`: such a code admits nobody.
   */
  async consume(raw: unknown): Promise<InviteEntry | null> {
    const code = normalizeInviteCode(raw);
    if (!code) return null;
    return this.entry(await this.kv.getdel(this.key(code)));
  }

  /**
   * `consume` for a code already reduced to its hash (`inviteHash`), e.g. one a sign-up flow kept
   * in its state while the person was at Google. Same rules: destroyed whatever it held.
   */
  async consumeHash(hash: string): Promise<InviteEntry | null> {
    if (!HASH_RE.test(hash)) return null;
    return this.entry(await this.kv.getdel(globalKey("invite", hash)));
  }

  /** Deletes a live invite. True when one was there. */
  async revoke(raw: unknown): Promise<boolean> {
    const code = normalizeInviteCode(raw);
    if (!code) return false;
    return (await this.kv.del(this.key(code))) > 0;
  }

  /** Brute-force guard for redeeming at sign-up: the attempt count in the current window. */
  async recordAttempt(ip: string, windowSeconds = INVITE_REDEEM_WINDOW_SECONDS): Promise<number> {
    return this.kv.incrWithTtl(globalKey("rl", "invite", sha256(ip)), windowSeconds);
  }

  private entry(raw: string | null): InviteEntry | null {
    if (raw === null) return null;
    let parsed: ReturnType<typeof EntrySchema.safeParse> | null = null;
    try {
      parsed = EntrySchema.safeParse(JSON.parse(raw));
    } catch {
      parsed = null;
    }
    if (!parsed?.success) {
      console.error("[invites] unreadable invite entry");
      return null;
    }
    // The KV TTL should already have removed it; don't trust that alone.
    if (Date.parse(parsed.data.expiresAt) <= this.clock().getTime()) return null;
    return parsed.data;
  }
}
