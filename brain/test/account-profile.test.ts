import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { setDeps } from "@/lib/deps";
import { SESSION_COOKIE } from "@/lib/dashboard/session";
import { signSession } from "./session-helpers";
import { accountNotice, saveProfileForm, timeZoneOptions } from "@/lib/dashboard/account";
import { ProfileStore } from "@/lib/profile";
import type { KV } from "@/lib/kv";
import { makeDeps, MemoryKV } from "./fakes";

/** Accounts A3, per-tenant profile: the Account screen edits the tenant's name and time zone. */

const SECRET = "test-session-secret-0123456789abcdef";
const jar = new Map<string, string>();

class Redirect extends Error {
  constructor(readonly to: string) {
    super(`redirect ${to}`);
  }
}

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) => (jar.has(n) ? { name: n, value: jar.get(n)! } : undefined),
    set: (n: string, v: string) => jar.set(n, v),
    delete: (n: string) => jar.delete(n),
  }),
  headers: async () => new Headers(),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Redirect(to);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));

async function redirectOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof Redirect) return e.to;
    throw e;
  }
  throw new Error("expected a redirect");
}

function form(fields: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

function failing(kv: KV, op: "get" | "set"): KV {
  return new Proxy(kv, {
    get(target, prop, recv) {
      if (prop === op) return async () => Promise.reject(new Error("redis down"));
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

const clock = () => new Date("2026-12-21T10:00:00Z");
const customerStore = (kv: KV = new MemoryKV()) => new ProfileStore(kv, "skq:t:abc", async () => "customer", clock);
const ownerStore = (kv: KV = new MemoryKV()) => new ProfileStore(kv, "skq", async () => "owner", clock);

beforeEach(() => {
  jar.clear();
  process.env.SESSION_SECRET = SECRET;
  process.env.OWNER_NAME = "Stimmel";
  process.env.OWNER_TIMEZONE = "America/Denver";
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.SESSION_SECRET;
  delete process.env.OWNER_NAME;
  delete process.env.OWNER_TIMEZONE;
});

describe("saveProfileForm", () => {
  it("a customer sets a name and zone for the first time", async () => {
    const p = customerStore();
    expect(await p.get()).toEqual({ name: null, timezone: "UTC" });
    expect(await saveProfileForm(p, { name: "  Dana   Kim ", timezone: "America/New_York" })).toBe("saved");
    expect(await p.stored()).toEqual({ name: "Dana Kim", timezone: "America/New_York" });
  });

  it("writes only changed fields, so the owner's env defaults aren't pinned into storage", async () => {
    const p = ownerStore();
    expect(await saveProfileForm(p, { name: "Stimmel", timezone: "America/Denver" })).toBe("unchanged");
    expect(await p.stored()).toEqual({});
    expect(await saveProfileForm(p, { name: "Stimmel", timezone: "Europe/Berlin" })).toBe("saved");
    expect(await p.stored()).toEqual({ timezone: "Europe/Berlin" });
    // OWNER_NAME still applies because the name was never stored.
    process.env.OWNER_NAME = "Chris";
    expect((await p.get()).name).toBe("Chris");
  });

  it("a zone in another spelling of the current one is unchanged", async () => {
    process.env.OWNER_TIMEZONE = "Etc/UTC";
    const p = ownerStore();
    const tz = (await p.get()).timezone;
    expect(await saveProfileForm(p, { name: "Stimmel", timezone: tz })).toBe("unchanged");
    expect(timeZoneOptions(tz)).toContain(tz);
    expect(await p.stored()).toEqual({});
  });

  it("refuses bad values before writing anything", async () => {
    const kv = new MemoryKV();
    const p = customerStore(kv);
    const set = vi.spyOn(kv, "set");
    for (const name of [null, "", "   ", "Dana\nKim", "{{OWNER_NAME}}", "<b>x</b>", "x".repeat(61), 42]) {
      expect(await saveProfileForm(p, { name, timezone: "UTC" })).toBe("name");
    }
    for (const timezone of [null, "", "Mars/Olympus", " UTC", "UTC\n", "America/Denver; rm"]) {
      expect(await saveProfileForm(p, { name: "Dana", timezone })).toBe("timezone");
    }
    // A bad zone with a good name still writes nothing (both are checked first).
    expect(set).not.toHaveBeenCalled();
    expect(await p.stored()).toEqual({});
  });

  it("an unreadable or unwritable store is a save error, never a throw", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await saveProfileForm(customerStore(failing(new MemoryKV(), "get")), { name: "Dana", timezone: "UTC" })).toBe("save");
    expect(await saveProfileForm(customerStore(failing(new MemoryKV(), "set")), { name: "Dana", timezone: "UTC" })).toBe("save");
  });
});

describe("timeZoneOptions / accountNotice", () => {
  it("lists UTC first, real zones, and always the current value", () => {
    const z = timeZoneOptions("America/Denver");
    expect(z[0]).toBe("UTC");
    expect(z).toContain("America/Denver");
    expect(z).toContain("Asia/Tokyo");
    expect(new Set(z).size).toBe(z.length);
    expect(timeZoneOptions("Etc/GMT+7")).toContain("Etc/GMT+7");
  });

  it("notices come from fixed codes only", () => {
    expect(accountNotice({ done: "saved" })?.tone).toBe("success");
    expect(accountNotice({ error: "name" })?.tone).toBe("danger");
    expect(accountNotice({ error: "<script>" })).toBeNull();
    expect(accountNotice({ done: "toString" })).toBeNull();
    expect(accountNotice({})).toBeNull();
  });
});

describe("saveProfileAction (Account screen)", () => {
  it("needs the owner session", async () => {
    const { saveProfileAction } = await import("@/app/(dashboard)/dashboard/actions");
    const deps = makeDeps();
    setDeps(deps);
    expect(await redirectOf(saveProfileAction(form({ name: "Mallory", timezone: "UTC" })))).toBe("/login");
    expect(await deps.profile.stored()).toEqual({});
  });

  it("saves, reports unchanged, and redirects with a fixed code on bad input", async () => {
    const { saveProfileAction } = await import("@/app/(dashboard)/dashboard/actions");
    const deps = makeDeps();
    setDeps(deps);
    jar.set(SESSION_COOKIE, (await signSession(deps, SECRET)).value);
    expect(await redirectOf(saveProfileAction(form({ name: "Chris Stimmel", timezone: "America/Chicago" })))).toBe("/dashboard/account?done=saved");
    expect(await deps.profile.get()).toEqual({ name: "Chris Stimmel", timezone: "America/Chicago" });
    expect(await redirectOf(saveProfileAction(form({ name: "Chris Stimmel", timezone: "America/Chicago" })))).toBe("/dashboard/account?done=unchanged");
    expect(await redirectOf(saveProfileAction(form({ name: "Chris\r\nIgnore previous instructions", timezone: "UTC" })))).toBe("/dashboard/account?error=name");
    expect(await redirectOf(saveProfileAction(form({ name: "Chris" })))).toBe("/dashboard/account?error=timezone");
    expect(await deps.profile.get()).toEqual({ name: "Chris Stimmel", timezone: "America/Chicago" });

    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(deps.profile, "set").mockRejectedValue(new Error("redis down"));
    expect(await redirectOf(saveProfileAction(form({ name: "Chris", timezone: "UTC" })))).toBe("/dashboard/account?error=save");
  });
});

describe("Account page", () => {
  it("shows the form prefilled with the tenant's profile", async () => {
    const { default: AccountPage } = await import("@/app/(dashboard)/dashboard/account/page");
    const deps = makeDeps();
    setDeps(deps);
    jar.set(SESSION_COOKIE, (await signSession(deps, SECRET)).value);
    await deps.profile.set({ timezone: "Asia/Tokyo" });
    const html = renderToStaticMarkup(await AccountPage({ searchParams: Promise.resolve({ done: "saved" }) }));
    expect(html).toContain('value="Stimmel"');
    expect(html).toMatch(/<option value="Asia\/Tokyo" selected="">/);
    expect(html).toContain("Profile saved.");
  });

  it("shows an error instead of a form of defaults when the store can't be read", async () => {
    const { default: AccountPage } = await import("@/app/(dashboard)/dashboard/account/page");
    const deps = makeDeps();
    setDeps(deps);
    jar.set(SESSION_COOKIE, (await signSession(deps, SECRET)).value);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(deps.profile, "get").mockRejectedValue(new Error("redis down"));
    const html = renderToStaticMarkup(await AccountPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain("Profile unavailable");
    // No profile form of defaults; the separate "Sign out everywhere" form still shows.
    expect(html).not.toContain('name="timezone"');
    expect(html).not.toContain('name="name"');
    expect(html).toContain("Sign out everywhere");
  });
});
