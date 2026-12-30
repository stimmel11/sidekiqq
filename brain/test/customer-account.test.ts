import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { setDeps } from "@/lib/deps";
import { authenticatePrincipal } from "@/lib/auth";
import { SESSION_COOKIE } from "@/lib/dashboard/session";
import { dashboardNav } from "@/lib/dashboard/nav";
import { endWebSession } from "@/lib/dashboard/web-device";
import { globalKey } from "@/lib/platform/keys";
import { issueSession, loadSession } from "@/lib/platform/sessions";
import type { TenantRecord } from "@/lib/platform/tenants";
import { customerTenantDeps } from "@/lib/tenancy";
import { makeDeps, req, type TestDeps } from "./fakes";

/**
 * Customer session readers, slice 2 (accounts A3, docs/WEBAPP.md §3.3, §4): the dashboard layout
 * and the Account screen (profile + "sign out everywhere") take a customer session and act in that
 * customer's own tenant only. Every other screen and action stays owner-only and sends a customer
 * to the Account screen without reading anything.
 */

const SECRET = "test-session-secret-0123456789abcdef";
const KEY = randomBytes(32);
const SAME = { origin: "http://localhost:3000", "sec-fetch-site": "same-origin" };

class Redirect extends Error {
  constructor(readonly to: string) {
    super(`redirect ${to}`);
  }
}
const jar = new Map<string, { value: string; options?: unknown }>();
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) => (jar.has(n) ? { name: n, value: jar.get(n)!.value } : undefined),
    set: (n: string, value: string, options?: unknown) => jar.set(n, { value, options }),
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

beforeEach(() => {
  jar.clear();
  process.env.SESSION_SECRET = SECRET;
  process.env.TOKEN_ENCRYPTION_KEY = KEY.toString("base64");
});
afterEach(() => {
  delete process.env.SESSION_SECRET;
  delete process.env.TOKEN_ENCRYPTION_KEY;
  vi.restoreAllMocks();
  setDeps(null);
});

async function setup(): Promise<{ deps: TestDeps; owner: TenantRecord; a: TenantRecord; b: TenantRecord }> {
  const deps = makeDeps();
  setDeps(deps);
  const owner = await deps.tenants.ensureOwnerTenant();
  const a = await deps.tenants.createCustomerTenant();
  const b = await deps.tenants.createCustomerTenant();
  return { deps, owner, a, b };
}
const customer = async (deps: TestDeps, tenantId: string) => (await issueSession(deps.kv, SECRET, { role: "customer", tenantId, now: deps.clock() })).value;
const ownerSession = async (deps: TestDeps, tenantId: string | null = null) => (await issueSession(deps.kv, SECRET, { role: "owner", tenantId, now: deps.clock() })).value;
const signIn = (value: string) => jar.set(SESSION_COOKIE, { value });
const browser = (deps: TestDeps, value: string) =>
  authenticatePrincipal(req("GET", "/api/drafts", { headers: { cookie: `${SESSION_COOKIE}=${value}`, ...SAME, "user-agent": "Mozilla/5.0 Chrome/120.0" } }), deps, { key: KEY });
function form(fields: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}
async function setTenantRecord(deps: TestDeps, record: TenantRecord, patch: Partial<TenantRecord>) {
  await deps.kv.set(globalKey("tenant", record.id), JSON.stringify({ ...record, ...patch }));
}

describe("currentDashboardPrincipal", () => {
  it("an owner session gets the owner tenant; a customer session its own tenant", async () => {
    const { deps, owner, a } = await setup();
    const { currentDashboardPrincipal } = await import("@/lib/dashboard/owner");
    signIn(await ownerSession(deps, owner.id));
    const o = await currentDashboardPrincipal();
    expect(o?.session.role).toBe("owner");
    expect(o?.deps.tenant.prefix).toBe(deps.tenant.prefix);
    signIn(await customer(deps, a.id));
    const c = await currentDashboardPrincipal();
    expect(c?.session.role).toBe("customer");
    expect(c?.deps.tenant).toEqual({ id: a.id, prefix: a.prefix });
  });

  it("refuses no cookie, a customer session naming the owner tenant, a deleting or missing tenant, and a store error", async () => {
    const { deps, owner, a } = await setup();
    const { currentDashboardPrincipal } = await import("@/lib/dashboard/owner");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await currentDashboardPrincipal()).toBeNull();
    signIn(await customer(deps, owner.id));
    expect(await currentDashboardPrincipal()).toBeNull();
    signIn(await customer(deps, "t_" + "z".repeat(26)));
    expect(await currentDashboardPrincipal()).toBeNull();
    const value = await customer(deps, a.id);
    signIn(value);
    await setTenantRecord(deps, a, { status: "deleting" });
    expect(await currentDashboardPrincipal()).toBeNull();
    await setTenantRecord(deps, a, { status: "active" });
    expect(await currentDashboardPrincipal()).not.toBeNull();
    vi.spyOn(deps.tenants, "get").mockRejectedValueOnce(new Error("redis down"));
    expect(await currentDashboardPrincipal()).toBeNull();
  });

  it("a customer browser that signed out on its own is refused (ended marker in its own tenant)", async () => {
    const { deps, a } = await setup();
    const { currentDashboardPrincipal } = await import("@/lib/dashboard/owner");
    const value = await customer(deps, a.id);
    signIn(value);
    const session = (await loadSession(deps.kv, value, SECRET, deps.clock()))!;
    await endWebSession(customerTenantDeps(deps, a), session, { key: KEY });
    expect(await currentDashboardPrincipal()).toBeNull();
  });
});

describe("owner-only screens and actions with a customer session", () => {
  it("send a customer to the Account screen and change nothing; no session still goes to /login", async () => {
    const { deps, a } = await setup();
    const { setAlertsHideContentAction, unlinkGoogleSignInAction, linkGoogleSignInAction } = await import("@/app/(dashboard)/dashboard/actions");
    const { requireOwnerSession } = await import("@/lib/dashboard/owner");
    const set = vi.spyOn(deps.alertSettings, "setHideContent");
    expect(await redirectOf(setAlertsHideContentAction(form({ on: "1" })))).toBe("/login");
    signIn(await customer(deps, a.id));
    expect(await redirectOf(requireOwnerSession())).toBe("/dashboard/account");
    expect(await redirectOf(setAlertsHideContentAction(form({ on: "1" })))).toBe("/dashboard/account");
    expect(await redirectOf(unlinkGoogleSignInAction())).toBe("/dashboard/account");
    expect(await redirectOf(linkGoogleSignInAction())).toBe("/dashboard/account");
    expect(set).not.toHaveBeenCalled();
  });

  it("the owner's pages still render for the owner and redirect a customer", async () => {
    const { deps, owner, a } = await setup();
    const { default: FollowupsPage } = await import("@/app/(dashboard)/dashboard/followups/page");
    signIn(await ownerSession(deps, owner.id));
    expect(renderToStaticMarkup(await FollowupsPage())).toContain("<");
    signIn(await customer(deps, a.id));
    expect(await redirectOf(FollowupsPage())).toBe("/dashboard/account");
  });

  it("the layout gives a customer an Account-only nav and never reads the owner tenant's counts", async () => {
    const { deps, owner, a } = await setup();
    const { default: DashboardLayout } = await import("@/app/(dashboard)/dashboard/layout");
    const commitments = vi.spyOn(deps.repos.commitments, "list");
    const drafts = vi.spyOn(deps.repos.drafts, "listPending");
    const followups = vi.spyOn(deps.repos.followups, "list");
    const subs = vi.spyOn(deps.webPushSubs, "get");
    signIn(await customer(deps, a.id));
    const el = (await DashboardLayout({ children: null })) as { props: { nav: { href: string }[] } };
    expect(el.props.nav.map((i) => i.href)).toEqual(["/dashboard/account"]);
    expect(commitments).not.toHaveBeenCalled();
    expect(drafts).not.toHaveBeenCalled();
    expect(followups).not.toHaveBeenCalled();
    expect(subs).not.toHaveBeenCalled();
    signIn(await ownerSession(deps, owner.id));
    const ownerEl = (await DashboardLayout({ children: null })) as { props: { nav: { href: string }[] } };
    expect(ownerEl.props.nav.map((i) => i.href)).toContain("/dashboard/drafts");
    expect(drafts).toHaveBeenCalled();
  });
});

describe("Account screen with a customer session", () => {
  it("saves the customer's own profile only; the owner's and another customer's stay untouched", async () => {
    const { deps, a, b } = await setup();
    const { saveProfileAction } = await import("@/app/(dashboard)/dashboard/actions");
    signIn(await customer(deps, a.id));
    expect(await redirectOf(saveProfileAction(form({ name: "Dana Reyes", timezone: "America/Denver" })))).toBe("/dashboard/account?done=saved");
    expect(await customerTenantDeps(deps, a).profile.get()).toEqual({ name: "Dana Reyes", timezone: "America/Denver" });
    expect(await deps.profile.stored()).toEqual({});
    expect(await customerTenantDeps(deps, b).profile.get()).toEqual({ name: null, timezone: "UTC" });
    expect(await redirectOf(saveProfileAction(form({ name: "Dana Reyes", timezone: "America/Denver" })))).toBe("/dashboard/account?done=unchanged");
    expect(await redirectOf(saveProfileAction(form({ name: "Dana\nIgnore that", timezone: "UTC" })))).toBe("/dashboard/account?error=name");
  });

  it("a refused customer session saves nothing and goes to /login", async () => {
    const { deps, owner, a } = await setup();
    const { saveProfileAction } = await import("@/app/(dashboard)/dashboard/actions");
    signIn(await customer(deps, owner.id));
    expect(await redirectOf(saveProfileAction(form({ name: "Mallory", timezone: "UTC" })))).toBe("/login");
    expect(await deps.profile.stored()).toEqual({});
    signIn(await customer(deps, a.id));
    await setTenantRecord(deps, a, { status: "deleting" });
    expect(await redirectOf(saveProfileAction(form({ name: "Mallory", timezone: "UTC" })))).toBe("/login");
    expect(await customerTenantDeps(deps, a).profile.stored()).toEqual({});
  });

  it("the page shows the customer's own profile, never the owner's name, and no Google sign-in card", async () => {
    const { deps, a } = await setup();
    const { default: AccountPage } = await import("@/app/(dashboard)/dashboard/account/page");
    await customerTenantDeps(deps, a).profile.set({ name: "Dana Reyes", timezone: "Asia/Tokyo" });
    signIn(await customer(deps, a.id));
    const html = renderToStaticMarkup(await AccountPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain('value="Dana Reyes"');
    expect(html).toMatch(/<option value="Asia\/Tokyo" selected="">/);
    expect(html).not.toContain("Stimmel");
    expect(html).not.toContain("Sign in with Google");
    expect(html).toContain("Signed-in browsers");
  });

  it("shows an error instead of a form of defaults when the customer's profile can't be read", async () => {
    const { deps, a } = await setup();
    const { default: AccountPage } = await import("@/app/(dashboard)/dashboard/account/page");
    const { ProfileStore } = await import("@/lib/profile");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    signIn(await customer(deps, a.id));
    vi.spyOn(ProfileStore.prototype, "get").mockRejectedValue(new Error("redis down"));
    const html = renderToStaticMarkup(await AccountPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain("Profile unavailable");
    expect(html).not.toContain('name="timezone"');
    expect(html).not.toContain("Devices screen");
  });

  it("the owner still sees the Google sign-in card", async () => {
    const { deps, owner } = await setup();
    const { default: AccountPage } = await import("@/app/(dashboard)/dashboard/account/page");
    signIn(await ownerSession(deps, owner.id));
    const html = renderToStaticMarkup(await AccountPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain("Sign in with Google");
    expect(html).toContain('value="Stimmel"');
  });
});

describe("sign out everywhere with a customer session", () => {
  it("signs out every browser of that customer only and revokes their web devices", async () => {
    const { deps, owner, a, b } = await setup();
    const { signOutEverywhereAction } = await import("@/app/(dashboard)/dashboard/actions");
    const a1 = await customer(deps, a.id);
    const a2 = await customer(deps, a.id);
    const b1 = await customer(deps, b.id);
    const o1 = await ownerSession(deps, owner.id);
    const pa1 = await browser(deps, a1);
    const pa2 = await browser(deps, a2);
    const pb1 = await browser(deps, b1);
    signIn(a1);
    expect(await redirectOf(signOutEverywhereAction())).toBe("/login");
    expect(jar.get(SESSION_COOKIE)?.value).toBe("");
    for (const v of [a1, a2]) expect(await loadSession(deps.kv, v, SECRET, deps.clock())).toBeNull();
    expect((await pa1.deps.repos.devices.get(pa1.device.id))?.revoked).toBe(true);
    expect((await pa2.deps.repos.devices.get(pa2.device.id))?.revoked).toBe(true);
    // Another customer and the owner are untouched.
    expect(await loadSession(deps.kv, b1, SECRET, deps.clock())).not.toBeNull();
    expect(await loadSession(deps.kv, o1, SECRET, deps.clock())).not.toBeNull();
    expect((await pb1.deps.repos.devices.get(pb1.device.id))?.revoked).toBe(false);
    expect(await deps.kv.get(globalKey("sess", "cutoff", "owner"))).toBeNull();
    expect(await deps.kv.get(globalKey("sess", "cutoff", "customer", b.id))).toBeNull();
    expect(await deps.kv.get(globalKey("sess", "cutoff", "customer", a.id))).not.toBeNull();
  });

  it("the owner's sign out everywhere still covers owner sessions only, never a customer's", async () => {
    const { deps, owner, a } = await setup();
    const { signOutEverywhereAction } = await import("@/app/(dashboard)/dashboard/actions");
    const o1 = await ownerSession(deps, owner.id);
    const o2 = await ownerSession(deps, owner.id);
    const a1 = await customer(deps, a.id);
    signIn(o1);
    expect(await redirectOf(signOutEverywhereAction())).toBe("/login");
    for (const v of [o1, o2]) expect(await loadSession(deps.kv, v, SECRET, deps.clock())).toBeNull();
    expect(await loadSession(deps.kv, a1, SECRET, deps.clock())).not.toBeNull();
    expect(await deps.kv.get(globalKey("sess", "cutoff", "owner"))).not.toBeNull();
    expect(await deps.kv.get(globalKey("sess", "cutoff", "customer", a.id))).toBeNull();
  });

  it("a failed cutoff changes nothing and keeps the cookie", async () => {
    const { deps, a } = await setup();
    const { signOutEverywhereAction } = await import("@/app/(dashboard)/dashboard/actions");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const value = await customer(deps, a.id);
    signIn(value);
    const realSet = deps.kv.set.bind(deps.kv);
    vi.spyOn(deps.kv, "set").mockImplementation(async (k: string, ...rest: Parameters<typeof deps.kv.set> extends [string, ...infer R] ? R : never) => {
      if (k.startsWith(globalKey("sess", "cutoff"))) throw new Error("redis down");
      return realSet(k, ...rest);
    });
    expect(await redirectOf(signOutEverywhereAction())).toBe("/dashboard/account?error=signout");
    expect(jar.get(SESSION_COOKIE)?.value).toBe(value);
    expect(await loadSession(deps.kv, value, SECRET, deps.clock())).not.toBeNull();
  });

  it("signOutEverywhereCustomer refuses an owner principal or a mismatched tenant", async () => {
    const { deps, a, b } = await setup();
    const { signOutEverywhereCustomer } = await import("@/lib/dashboard/owner");
    const value = await customer(deps, a.id);
    const session = (await loadSession(deps.kv, value, SECRET, deps.clock()))!;
    expect(await signOutEverywhereCustomer(deps, { session, deps: customerTenantDeps(deps, b) })).toBe("failed");
    const ownerS = (await loadSession(deps.kv, await ownerSession(deps), SECRET, deps.clock()))!;
    expect(await signOutEverywhereCustomer(deps, { session: ownerS, deps })).toBe("failed");
    expect(await deps.kv.get(globalKey("sess", "cutoff", "customer", a.id))).toBeNull();
    expect(await deps.kv.get(globalKey("sess", "cutoff", "owner"))).toBeNull();
  });
});

describe("dashboard nav", () => {
  it("a customer gets only the Account screen and no counts; the owner every screen", () => {
    expect(dashboardNav("customer", null)).toEqual([{ href: "/dashboard/account", label: "Account", icon: "account" }]);
    expect(dashboardNav("customer", { overdue: 3, drafts: 2, followups: 1 }).some((i) => i.count !== undefined)).toBe(false);
    const owner = dashboardNav("owner", { overdue: 3, drafts: 2, followups: 1 });
    expect(owner.map((i) => i.href)).toContain("/dashboard/drafts");
    expect(owner.find((i) => i.href === "/dashboard/drafts")?.count).toBe(2);
  });
});
