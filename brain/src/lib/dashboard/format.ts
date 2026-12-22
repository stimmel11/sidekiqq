import type { TenantDeps } from "../deps";

/**
 * Date formatting for the dashboard in the signed-in tenant's own zone (accounts A3). Every
 * formatter takes the zone explicitly; pages get it once from `dashboardTimeZone(deps)`, which
 * reads the tenant's profile (owner: OWNER_TIMEZONE unless stored). Nothing here reads env.
 */

export async function dashboardTimeZone(deps: Pick<TenantDeps, "profile">): Promise<string> {
  return (await deps.profile.resolve()).timezone;
}

export function formatDay(iso: string | undefined, tz: string, now: Date = new Date()): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const day = (x: Date) => x.toLocaleDateString("en-CA", { timeZone: tz });
  const diff = Math.round((Date.parse(day(d)) - Date.parse(day(now))) / 86_400_000);
  if (diff === 0) return "today";
  if (diff === 1) return "tomorrow";
  if (diff === -1) return "yesterday";
  return d.toLocaleDateString("en-US", { timeZone: tz, month: "short", day: "numeric", ...(Math.abs(diff) > 300 ? { year: "numeric" } : {}) });
}

export function formatDateTime(iso: string | undefined, tz: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("en-US", { timeZone: tz, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

export function formatLongToday(tz: string, now: Date = new Date()): string {
  return now.toLocaleDateString("en-US", { timeZone: tz, weekday: "long", month: "long", day: "numeric" });
}

/** Brief section titles arrive in caps ("TODAY", "FOLLOW-UP NEEDED"); show them in sentence case. */
export function sentenceCase(s: string): string {
  const lower = s.trim().toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
