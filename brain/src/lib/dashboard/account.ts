import { normalizeProfileName, normalizeTimeZone, ProfileInputError, type ProfileStore, type TenantProfile } from "../profile";

/**
 * Account screen (docs/WEBAPP.md §3.1, accounts A3 per-tenant profile): the account holder edits
 * their own name and time zone. Owner session only for now (the dashboard is owner-only until
 * Google sign-in); the same helpers serve a customer's session once that lands.
 */

/** Fixed texts for the Account screen's outcome codes (never echoes the query). */
const DONE: Record<string, string> = {
  signed_up: "Welcome to SideKiqq. Your account is ready: check your name and time zone below.",
  saved: "Profile saved. SideKiqq uses it from your next request.",
  unchanged: "Nothing changed.",
  google_linked: "Google sign-in linked. You can now sign in with that Google account.",
  google_unlinked: "Google sign-in removed. Signed-in browsers stay signed in.",
  google_unlinked_none: "No Google account was linked.",
};
const ERRORS: Record<string, string> = {
  name: "Use 1–60 letters, spaces or . , ' ’ - for your name.",
  timezone: "Pick a time zone from the list.",
  save: "Couldn't save your profile. Reload and try again.",
  signout: "Couldn't sign out everywhere. Nothing changed; try again in a minute.",
  google_taken: "That Google account is already linked to another SideKiqq account.",
  google_failed: "Couldn't link Google sign-in. Try again in a minute.",
  google_cancelled: "Google sign-in was cancelled. Nothing changed.",
  google_expired: "That Google sign-in took too long or was already used. Try again.",
  google_invalid: "That Google sign-in didn't start in this browser. Try again.",
  google_session: "Your session ended before Google answered. Sign in and try again.",
  google_disabled: "Google sign-in is turned off on the server (GOOGLE_SIGNIN).",
  google_rate_limited: "Too many Google sign-in attempts. Wait 15 minutes and try again.",
  google_unlink: "Couldn't remove Google sign-in. Nothing changed; try again in a minute.",
};

export function accountNotice(q: { done?: string; error?: string }): { tone: "success" | "danger"; text: string } | null {
  if (q.error && Object.prototype.hasOwnProperty.call(ERRORS, q.error)) return { tone: "danger", text: ERRORS[q.error]! };
  if (q.done && Object.prototype.hasOwnProperty.call(DONE, q.done)) return { tone: "success", text: DONE[q.done]! };
  return null;
}

/**
 * The IANA zones the runtime knows, for the picker, plus `UTC` (V8's list leaves it out) and the
 * current value if the list doesn't hold its spelling, so the select always shows what's saved.
 */
export function timeZoneOptions(current?: string | null): string[] {
  let zones: string[] = [];
  try {
    zones = Intl.supportedValuesOf("timeZone");
  } catch {
    zones = [];
  }
  const set = new Set(zones);
  set.add("UTC");
  if (current) set.add(current);
  return [...set].sort((a, b) => (a === "UTC" ? -1 : b === "UTC" ? 1 : a.localeCompare(b)));
}

export type ProfileSaveOutcome = "saved" | "unchanged" | "name" | "timezone" | "save";

/**
 * Validates the form and writes only the fields that differ from what the tenant sees now, so
 * submitting the form unchanged doesn't pin the owner's env defaults
 * into storage (lib/profile.ts has them). Both fields are checked before anything is written. Never throws.
 */
export async function saveProfileForm(profile: ProfileStore, fields: { name: unknown; timezone: unknown }): Promise<ProfileSaveOutcome> {
  const name = normalizeProfileName(fields.name);
  if (!name) return "name";
  const timezone = normalizeTimeZone(fields.timezone);
  if (!timezone) return "timezone";
  let current: TenantProfile;
  try {
    current = await profile.get();
  } catch (err) {
    console.error("[account] profile unreadable", (err as Error)?.message);
    return "save";
  }
  const patch: { name?: string; timezone?: string } = {};
  if (name !== current.name) patch.name = name;
  if (timezone !== current.timezone) patch.timezone = timezone;
  if (!("name" in patch) && !("timezone" in patch)) return "unchanged";
  try {
    await profile.set(patch);
    return "saved";
  } catch (err) {
    if (err instanceof ProfileInputError) return err.field;
    console.error("[account] profile save failed", (err as Error)?.message);
    return "save";
  }
}
