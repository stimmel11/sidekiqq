import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { legacyOwnerScope, tenantDeps } from "@/lib/deps";
import { dashboardTimeZone, formatDateTime, formatDay, formatLongToday } from "@/lib/dashboard/format";
import { ProfileStore, profileDefaultsKind } from "@/lib/profile";
import { dateNeedsZone } from "@/lib/util";
import { platformRoot } from "@/lib/platform/keys";
import { CommitmentsRepo } from "@/lib/repos/commitments";
import { DraftsRepo } from "@/lib/repos/drafts";
import { customerTenantDeps } from "@/lib/tenancy";
import { makeDeps, MemoryKV } from "./fakes";

/**
 * Accounts A3, per-tenant profile slice 2: zone-less due dates, draft read-backs and the dashboard
 * use the tenant's own profile zone. Nothing outside env.ts/profile.ts reads OWNER_TIMEZONE.
 */

const NOW = new Date("2026-10-16T15:00:00Z");
const ENV_TZ = process.env.OWNER_TIMEZONE;

afterEach(() => {
  if (ENV_TZ === undefined) delete process.env.OWNER_TIMEZONE;
  else process.env.OWNER_TIMEZONE = ENV_TZ;
});

const src = { kind: "voice" as const };

describe("CommitmentsRepo uses the zone it is given", () => {
  it("pins date-only and zone-less due dates in that zone, keeps zoned ISO, on add and update", async () => {
    const kv = new MemoryKV(() => NOW.getTime());
    const repo = new CommitmentsRepo(kv, "sk:t:z", () => NOW, async () => "Asia/Tokyo");
    const { commitment } = await repo.add({ who: "Dana", what: "Send deck", dueAt: "2026-10-20", source: src, confidence: "CONFIRMED" });
    expect(commitment.dueAt).toBe("2026-10-20T14:59:00.000Z"); // 23:59 JST
    const zoneless = await repo.update(commitment.id, { dueAt: "2026-10-21T09:00:00" });
    expect(zoneless?.dueAt).toBe("2026-10-21T00:00:00.000Z"); // 09:00 JST
    const zoned = await repo.update(commitment.id, { dueAt: "2026-10-21T09:00:00Z" });
    expect(zoned?.dueAt).toBe("2026-10-21T09:00:00.000Z");
  });

  it("reads the zone on every write, so a profile change applies at once", async () => {
    const kv = new MemoryKV(() => NOW.getTime());
    let tz = "UTC";
    const repo = new CommitmentsRepo(kv, "sk:t:z", () => NOW, async () => tz);
    const a = await repo.add({ who: "Dana", what: "a", dueAt: "2026-10-20", source: src, confidence: "CONFIRMED" });
    expect(a.commitment.dueAt).toBe("2026-10-20T23:59:00.000Z");
    tz = "America/Denver";
    const b = await repo.add({ who: "Dana", what: "b", dueAt: "2026-10-20", source: src, confidence: "CONFIRMED" });
    expect(b.commitment.dueAt).toBe("2026-10-21T05:59:00.000Z");
  });

  it("doesn't read the zone when no due date is given", async () => {
    const kv = new MemoryKV(() => NOW.getTime());
    const repo = new CommitmentsRepo(kv, "sk:t:z", () => NOW, async () => {
      throw new Error("zone read");
    });
    const { commitment } = await repo.add({ who: "Dana", what: "no date", source: src, confidence: "CONFIRMED" });
    expect(commitment.dueAt).toBeUndefined();
    expect((await repo.update(commitment.id, { dueAt: null }))?.dueAt).toBeUndefined();
  });
});

describe("the zone is read only when it matters", () => {
  const boom = async (): Promise<string> => {
    throw new Error("zone read");
  };

  it("dateNeedsZone: date-only and zone-less datetimes only", () => {
    for (const v of ["2026-10-20", "2026-10-20T09:00", "2026-10-20 09:00:00", "2026-10-20T09:00:00.123", " 2026-10-20 "]) expect(dateNeedsZone(v)).toBe(true);
    for (const v of ["2026-10-20T09:00:00Z", "2026-10-20T09:00:00-06:00", "Friday", "", undefined, null]) expect(dateNeedsZone(v)).toBe(false);
  });

  it("zoned ISO due dates and email drafts don't read the profile", async () => {
    const kv = new MemoryKV(() => NOW.getTime());
    const commitments = new CommitmentsRepo(kv, "sk:t:z", () => NOW, boom);
    const { commitment } = await commitments.add({ who: "Dana", what: "x", dueAt: "2026-10-20T09:00:00-06:00", source: src, confidence: "CONFIRMED" });
    expect(commitment.dueAt).toBe("2026-10-20T15:00:00.000Z");
    const drafts = new DraftsRepo(kv, "sk:t:z", () => NOW, boom);
    expect((await drafts.create({ to: ["dana@acme.com"], subject: "Hi", body: "Hello" })).readback).toContain("dana@acme.com");
  });
});

describe("DraftsRepo read-backs use the tenant zone by default", () => {
  const invite = { kind: "calendar_invite" as const, to: ["dana@acme.com"], subject: "Sync", body: "", when: { start: "2026-11-03T21:00:00Z", end: "2026-11-03T21:30:00Z" } };

  it("uses the repo's zone when the caller passes none, and the caller's when it does", async () => {
    const kv = new MemoryKV(() => NOW.getTime());
    const repo = new DraftsRepo(kv, "sk:t:z", () => NOW, async () => "Asia/Tokyo");
    expect((await repo.create(invite)).readback).toContain("Wed Nov 4 6–6:30 am");
    expect((await repo.create(invite, { timeZone: "America/Denver" })).readback).toContain("Tue Nov 3 2–2:30 pm");
  });
});

describe("tenantDeps wires the profile zone into the repos", () => {
  it("customer: UTC until set, then its own zone; never OWNER_TIMEZONE. Owner keeps OWNER_TIMEZONE.", async () => {
    process.env.OWNER_TIMEZONE = "America/Denver";
    const deps = makeDeps({ now: NOW });
    const owner = tenantDeps(deps, legacyOwnerScope());
    const record = await deps.tenants.createCustomerTenant();
    const cdeps = customerTenantDeps(deps, record);
    const add = (d: typeof owner, what: string) => d.repos.commitments.add({ who: "Dana", what, dueAt: "2026-10-20", source: src, confidence: "CONFIRMED" });

    expect((await add(cdeps, "c1")).commitment.dueAt).toBe("2026-10-20T23:59:00.000Z"); // UTC
    expect((await add(owner, "o1")).commitment.dueAt).toBe("2026-10-21T05:59:00.000Z"); // Denver (MDT)

    await cdeps.profile.set({ timezone: "Asia/Tokyo" });
    expect((await add(cdeps, "c2")).commitment.dueAt).toBe("2026-10-20T14:59:00.000Z");
    const d = await cdeps.repos.drafts.create({ kind: "calendar_invite", to: ["dana@acme.com"], subject: "Sync", body: "", when: { start: "2026-11-03T21:00:00Z", end: "2026-11-03T21:30:00Z" } });
    expect(d.readback).toContain("Wed Nov 4 6–6:30 am");
    // The owner is untouched by the customer's profile.
    expect((await add(owner, "o2")).commitment.dueAt).toBe("2026-10-21T05:59:00.000Z");
  });

  it("an owner who stored a zone gets it instead of OWNER_TIMEZONE", async () => {
    process.env.OWNER_TIMEZONE = "America/Denver";
    const deps = makeDeps({ now: NOW });
    const owner = tenantDeps(deps, legacyOwnerScope());
    await owner.profile.set({ timezone: "Europe/Berlin" });
    const { commitment } = await owner.repos.commitments.add({ who: "Dana", what: "x", dueAt: "2026-10-20", source: src, confidence: "CONFIRMED" });
    expect(commitment.dueAt).toBe("2026-10-20T21:59:00.000Z"); // 23:59 CEST
  });
});

describe("owner on a customer-shaped prefix", () => {
  it("gets OWNER_TIMEZONE when g:owner names it, UTC (customer defaults) when g:owner is unreadable", async () => {
    process.env.OWNER_TIMEZONE = "America/Denver";
    const kv = new MemoryKV(() => NOW.getTime());
    const repoFor = (ownerId: () => Promise<string | null>) => {
      const prefix = `${platformRoot()}:t:own`;
      const profile = new ProfileStore(kv, prefix, profileDefaultsKind({ id: "own", prefix }, ownerId), () => NOW);
      return new CommitmentsRepo(kv, prefix, () => NOW, async () => (await profile.resolve()).timezone);
    };
    const named = await repoFor(async () => "own").add({ who: "Dana", what: "a", dueAt: "2026-10-20", source: src, confidence: "CONFIRMED" });
    expect(named.commitment.dueAt).toBe("2026-10-21T05:59:00.000Z");
    const unreadable = await repoFor(async () => {
      throw new Error("kv down");
    }).add({ who: "Dana", what: "b", dueAt: "2026-10-20", source: src, confidence: "CONFIRMED" });
    expect(unreadable.commitment.dueAt).toBe("2026-10-20T23:59:00.000Z");
  });
});

describe("dashboard formatting takes the zone explicitly", () => {
  const at = "2026-10-17T03:30:00Z"; // Oct 16 21:30 in Denver, Oct 17 12:30 in Tokyo

  it("formats days, times and the long date in the given zone", () => {
    const now = new Date("2026-10-16T12:00:00Z"); // Oct 16 in both zones
    expect(formatDay(at, "America/Denver", now)).toBe("today");
    expect(formatDay(at, "Asia/Tokyo", now)).toBe("tomorrow");
    expect(formatDay(undefined, "UTC")).toBe("");
    expect(formatDay("nope", "UTC")).toBe("");
    expect(formatDateTime(at, "America/Denver")).toBe("Oct 16, 9:30 PM");
    expect(formatDateTime(at, "Asia/Tokyo")).toBe("Oct 17, 12:30 PM");
    expect(formatLongToday("America/Denver", new Date(at))).toBe("Friday, October 16");
    expect(formatLongToday("Asia/Tokyo", new Date(at))).toBe("Saturday, October 17");
  });

  it("dashboardTimeZone reads the tenant profile", async () => {
    process.env.OWNER_TIMEZONE = "America/Denver";
    const kv = new MemoryKV(() => NOW.getTime());
    const owner = new ProfileStore(kv, "sk", async () => "owner", () => NOW);
    expect(await dashboardTimeZone({ profile: owner })).toBe("America/Denver");
    await owner.set({ timezone: "Asia/Tokyo" });
    expect(await dashboardTimeZone({ profile: owner })).toBe("Asia/Tokyo");
    expect(await dashboardTimeZone({ profile: new ProfileStore(kv, "sk:t:x", async () => "customer", () => NOW) })).toBe("UTC");
  });
});

describe("OWNER_TIMEZONE stays behind the profile", () => {
  it("only lib/env.ts and lib/profile.ts read config.ownerTimezone or OWNER_TIMEZONE", () => {
    const root = join(__dirname, "..", "src");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(name)) files.push(p);
      }
    };
    walk(root);
    const offenders = files
      .filter((f) => /config\.ownerTimezone|["'`]OWNER_TIMEZONE["'`]|process\.env\.OWNER_TIMEZONE/.test(readFileSync(f, "utf8")))
      .map((f) => relative(root, f).replace(/\\/g, "/"))
      .sort();
    expect(offenders).toEqual(["lib/env.ts", "lib/profile.ts"]);
  });
});
