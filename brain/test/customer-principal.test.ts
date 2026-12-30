import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDeps, type Deps } from "@/lib/deps";
import { authenticatePrincipal, requireOwnerOrSessionTenant } from "@/lib/auth";
import { endWebSession, SessionEndedError, sessionWebDevice } from "@/lib/dashboard/web-device";
import { SESSION_COOKIE } from "@/lib/dashboard/session";
import { issuePairCode, redeemPairCode } from "@/lib/pairing";
import { globalKey } from "@/lib/platform/keys";
import { issueSession, loadSession, revokeAllSessions, sessionScope } from "@/lib/platform/sessions";
import type { TenantRecord } from "@/lib/platform/tenants";
import { customerTenantDeps, sessionTenantDeps } from "@/lib/tenancy";
import { GET as listDrafts } from "@/app/api/drafts/route";
import { draftFingerprint } from "@/lib/confirmation";
import { POST as approve } from "@/app/api/drafts/[id]/approve/route";
import { makeDeps, params, req, type TestDeps } from "./fakes";

const jar = new Map<string, { value: string; options?: unknown }>();
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) => (jar.has(n) ? { name: n, value: jar.get(n)!.value } : undefined),
    set: (n: string, value: string, options?: unknown) => jar.set(n, { value, options }),
    delete: (n: string) => jar.delete(n),
  }),
  headers: async () => new Headers(),
}));

/**
 * Customer session readers, slice 1 (accounts A3, docs/WEBAPP.md §3.3, §4.2): `withPrincipal` and
 * the session pair-code route route a customer session to its own tenant, only when that tenant
 * is an active customer and not the owner. The owner's data is never reachable from it.
 */

const SECRET = "test-session-secret-0123456789abcdef";
const KEY = randomBytes(32);
const SAME = { origin: "http://localhost:3000", "sec-fetch-site": "same-origin" };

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
const cookieOf = (value: string) => `${SESSION_COOKIE}=${value}`;
const customer = async (deps: TestDeps, tenantId: string) => (await issueSession(deps.kv, SECRET, { role: "customer", tenantId, now: deps.clock() })).value;
const principalReq = (value: string, method = "GET", path = "/api/drafts") =>
  req(method, path, { headers: { cookie: cookieOf(value), ...(method === "GET" ? {} : SAME), "user-agent": "Mozilla/5.0 (Linux; Android 14) Chrome/120.0" } });
const pairReq = (value: string, extra: Record<string, string> = SAME) => req("POST", "/api/devices/pair-code", { headers: { cookie: cookieOf(value), ...extra } });

async function webDevices(deps: Deps) {
  return (await deps.repos.devices.list()).filter((d) => d.kind === "web" && !d.revoked);
}

async function setTenantRecord(deps: TestDeps, record: TenantRecord, patch: Partial<TenantRecord>) {
  await deps.kv.set(globalKey("tenant", record.id), JSON.stringify({ ...record, ...patch }));
}

describe("sessionTenantDeps", () => {
  it("routes an owner session to the owner tenant and a customer session to its own tenant", async () => {
    const { deps, owner, a } = await setup();
    expect((await sessionTenantDeps(deps, { role: "owner", tenantId: owner.id }))?.tenant.id).toBe(owner.id);
    const c = await sessionTenantDeps(deps, { role: "customer", tenantId: a.id });
    expect(c?.tenant).toEqual({ id: a.id, prefix: a.prefix });
    expect(c?.tenant.prefix).not.toBe(deps.tenant.prefix);
  });

  it("refuses a customer session that names the owner tenant, a missing, deleting or forged tenant", async () => {
    const { deps, owner, a, b } = await setup();
    expect(await sessionTenantDeps(deps, { role: "customer", tenantId: owner.id })).toBeNull();
    expect(await sessionTenantDeps(deps, { role: "customer", tenantId: "t_zzzzzzzzzzzzzzzzzzzzzzzzzz" })).toBeNull();
    await setTenantRecord(deps, a, { status: "deleting" });
    expect(await sessionTenantDeps(deps, { role: "customer", tenantId: a.id })).toBeNull();
    // A record can't make itself the owner, or move onto the owner's legacy prefix.
    await setTenantRecord(deps, b, { role: "owner" });
    expect(await sessionTenantDeps(deps, { role: "customer", tenantId: b.id })).toBeNull();
    await setTenantRecord(deps, b, { prefix: deps.tenant.prefix });
    expect(await sessionTenantDeps(deps, { role: "customer", tenantId: b.id })).toBeNull();
    await deps.kv.set(globalKey("tenant", b.id), "{not json");
    expect(await sessionTenantDeps(deps, { role: "customer", tenantId: b.id })).toBeNull();
  });

  it("refuses the owner tenant even while its record names the customer role", async () => {
    const { deps, owner } = await setup();
    await setTenantRecord(deps, owner, { role: "customer" });
    expect(await sessionTenantDeps(deps, { role: "customer", tenantId: owner.id })).toBeNull();
  });

  it("refuses a customer session naming the owner id while g:owner is missing", async () => {
    const { deps, owner } = await setup();
    await deps.kv.del(globalKey("owner"));
    expect(await sessionTenantDeps(deps, { role: "customer", tenantId: owner.id })).toBeNull();
  });

  it("refuses a malformed session shape", async () => {
    const { deps } = await setup();
    expect(await sessionTenantDeps(deps, { role: "customer", tenantId: null })).toBeNull();
    expect(await sessionTenantDeps(deps, { role: "admin" as "owner", tenantId: null })).toBeNull();
  });

  it("propagates a store error instead of guessing a tenant", async () => {
    const { deps, a } = await setup();
    vi.spyOn(deps.kv, "get").mockRejectedValue(new Error("down"));
    await expect(sessionTenantDeps(deps, { role: "customer", tenantId: a.id })).rejects.toThrow("down");
  });
});

describe("withPrincipal with a customer session", () => {
  it("mints this browser's web device in the customer's own tenant, never the owner's", async () => {
    const { deps, a } = await setup();
    const value = await customer(deps, a.id);
    const p = await authenticatePrincipal(principalReq(value), deps, { key: KEY });
    expect(p.via).toBe("session");
    expect(p.deps.tenant.id).toBe(a.id);
    expect(p.device.kind).toBe("web");
    const own = customerTenantDeps(deps, a);
    expect((await own.repos.devices.get(p.device.id))?.kind).toBe("web");
    expect(await webDevices(deps)).toEqual([]);
    // The same browser gets the same device again.
    const again = await authenticatePrincipal(principalReq(value, "POST", "/api/drafts/x/discard"), deps, { key: KEY });
    expect(again.device.id).toBe(p.device.id);
  });

  it("two customers get separate devices and separate data", async () => {
    const { deps, a, b } = await setup();
    const pa = await authenticatePrincipal(principalReq(await customer(deps, a.id)), deps, { key: KEY });
    const pb = await authenticatePrincipal(principalReq(await customer(deps, b.id)), deps, { key: KEY });
    expect(pa.deps.tenant.id).toBe(a.id);
    expect(pb.deps.tenant.id).toBe(b.id);
    expect(await pa.deps.repos.devices.get(pb.device.id)).toBeNull();
    expect(await pb.deps.repos.devices.get(pa.device.id)).toBeNull();
  });

  it("GET /api/drafts lists only the customer's own drafts", async () => {
    const { deps, a } = await setup();
    await deps.repos.drafts.create({ kind: "email", to: ["owner-client@acme.com"], subject: "Owner secret deal", body: "x" });
    const own = customerTenantDeps(deps, a);
    await own.repos.drafts.create({ kind: "email", to: ["c@example.com"], subject: "Customer note", body: "y" });
    const res = await listDrafts(principalReq(await customer(deps, a.id)), params({}));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("Customer note");
    expect(text).not.toContain("Owner secret deal");
  });

  it("refuses a customer session naming the owner tenant, a deleting or missing tenant, and mints nothing", async () => {
    const { deps, owner, a } = await setup();
    const create = vi.spyOn(deps.repos.devices, "create");
    await expect(authenticatePrincipal(principalReq(await customer(deps, owner.id)), deps, { key: KEY })).rejects.toMatchObject({ status: 401 });
    await expect(authenticatePrincipal(principalReq(await customer(deps, "t_zzzzzzzzzzzzzzzzzzzzzzzzzz")), deps, { key: KEY })).rejects.toMatchObject({
      status: 401,
    });
    const value = await customer(deps, a.id);
    await setTenantRecord(deps, a, { status: "deleting" });
    await expect(authenticatePrincipal(principalReq(value), deps, { key: KEY })).rejects.toMatchObject({ status: 401 });
    expect(create).not.toHaveBeenCalled();
    expect(await webDevices(deps)).toEqual([]);
    expect(await webDevices(customerTenantDeps(deps, a))).toEqual([]);
  });

  it("the owner tenant's drafts never come back for a customer session naming the owner", async () => {
    const { deps, owner } = await setup();
    await deps.repos.drafts.create({ kind: "email", to: ["owner-client@acme.com"], subject: "Owner secret deal", body: "x" });
    const res = await listDrafts(principalReq(await customer(deps, owner.id)), params({}));
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain("Owner secret deal");
  });

  it("a write still needs the fail-closed same-origin check", async () => {
    const { deps, a } = await setup();
    const value = await customer(deps, a.id);
    const bare = req("POST", "/api/drafts/x/discard", { headers: { cookie: cookieOf(value) } });
    await expect(authenticatePrincipal(bare, deps, { key: KEY })).rejects.toMatchObject({ status: 403 });
    const cross = req("POST", "/api/drafts/x/discard", { headers: { cookie: cookieOf(value), origin: "https://evil.example", "sec-fetch-site": "cross-site" } });
    await expect(authenticatePrincipal(cross, deps, { key: KEY })).rejects.toMatchObject({ status: 403 });
  });

  it("this tenant's sign out everywhere refuses the cookie; another tenant's doesn't", async () => {
    const { deps, a, b } = await setup();
    const va = await customer(deps, a.id);
    const vb = await customer(deps, b.id);
    deps.setNow(new Date(deps.clock().getTime() + 1000));
    await revokeAllSessions(deps.kv, { role: "customer", tenantId: a.id }, deps.clock());
    await expect(authenticatePrincipal(principalReq(va), deps, { key: KEY })).rejects.toMatchObject({ status: 401 });
    expect((await authenticatePrincipal(principalReq(vb), deps, { key: KEY })).deps.tenant.id).toBe(b.id);
  });

  it("minting re-checks the customer's own scope: a cutoff landing mid-request leaves no live device", async () => {
    const { deps, a } = await setup();
    const value = await customer(deps, a.id);
    const session = (await loadSession(deps.kv, value, SECRET, deps.clock()))!;
    const own = customerTenantDeps(deps, a);
    deps.setNow(new Date(deps.clock().getTime() + 1000));
    await revokeAllSessions(deps.kv, { role: "customer", tenantId: a.id }, deps.clock());
    await expect(sessionWebDevice(own, session, "ua", { key: KEY, scope: sessionScope(session) })).rejects.toBeInstanceOf(SessionEndedError);
    expect(await webDevices(own)).toEqual([]);
  });

  it("a customer session minted without its scope is treated as signed out (the owner scope never fits it)", async () => {
    const { deps, a } = await setup();
    const session = (await loadSession(deps.kv, await customer(deps, a.id), SECRET, deps.clock()))!;
    const own = customerTenantDeps(deps, a);
    await expect(sessionWebDevice(own, session, "ua", { key: KEY })).rejects.toBeInstanceOf(SessionEndedError);
    expect(await webDevices(own)).toEqual([]);
  });

  it("a browser signed out on its own is refused", async () => {
    const { deps, a } = await setup();
    const value = await customer(deps, a.id);
    const p = await authenticatePrincipal(principalReq(value), deps, { key: KEY });
    const session = (await loadSession(deps.kv, value, SECRET, deps.clock()))!;
    await endWebSession(p.deps, session, { key: KEY });
    await expect(authenticatePrincipal(principalReq(value), deps, { key: KEY })).rejects.toMatchObject({ status: 401 });
  });
});

describe("customer session sign-out and approve", () => {
  it("sign-out revokes the browser's web device in the customer's tenant", async () => {
    const { deps, a } = await setup();
    const value = await customer(deps, a.id);
    const p = await authenticatePrincipal(principalReq(value), deps, { key: KEY });
    jar.set(SESSION_COOKIE, { value });
    const { logout } = await import("@/lib/dashboard/owner");
    await logout(deps);
    expect((await p.deps.repos.devices.get(p.device.id))?.revoked).toBe(true);
    expect(await loadSession(deps.kv, value, SECRET, deps.clock())).toBeNull();
    await expect(authenticatePrincipal(principalReq(value), deps, { key: KEY })).rejects.toMatchObject({ status: 401 });
  });

  it("sign-out still revokes the web device while the tenant is being deleted", async () => {
    const { deps, a } = await setup();
    const value = await customer(deps, a.id);
    const p = await authenticatePrincipal(principalReq(value), deps, { key: KEY });
    await setTenantRecord(deps, a, { status: "deleting" });
    jar.set(SESSION_COOKIE, { value });
    const { logout } = await import("@/lib/dashboard/owner");
    await logout(deps);
    expect((await p.deps.repos.devices.get(p.device.id))?.revoked).toBe(true);
  });

  it("a customer session approves only with the confirmation fingerprint, in its own tenant", async () => {
    const { deps, a } = await setup();
    const own = customerTenantDeps(deps, a);
    const d = await own.repos.drafts.create({ kind: "email", to: ["c@example.com"], subject: "Hi", body: "y" });
    const value = await customer(deps, a.id);
    const res = await approve(req("POST", "/x", { headers: { cookie: cookieOf(value), ...SAME }, body: {} }), params({ id: d.id }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code?: string }).code).toBe("confirmation_required");
    expect((await own.repos.drafts.get(d.id))?.status).toBe("pending");
    // The owner tenant has no such draft: a customer session can't name one there.
    const ownerDraft = await deps.repos.drafts.create({ kind: "email", to: ["o@acme.com"], subject: "Owner", body: "x" });
    const cross = await approve(req("POST", "/x", { headers: { cookie: cookieOf(value), ...SAME }, body: { confirmation: draftFingerprint(ownerDraft) } }), params({ id: ownerDraft.id }));
    expect(cross.status).toBe(404);
    expect((await deps.repos.drafts.get(ownerDraft.id))?.status).toBe("pending");
    expect(deps.sender.sendDraft).not.toHaveBeenCalled();
  });
});

describe("session pair-code for a customer", () => {
  it("a code minted from a customer session pairs into that customer's tenant", async () => {
    const { deps, a } = await setup();
    const { via, deps: tenant } = await requireOwnerOrSessionTenant(pairReq(await customer(deps, a.id)), deps, process.env);
    expect(via).toBe("session");
    expect(tenant.tenant.id).toBe(a.id);
    const { code } = await issuePairCode(deps, tenant, 600);
    const redeemed = await redeemPairCode(deps, code);
    expect(redeemed?.deps.tenant).toEqual({ id: a.id, prefix: a.prefix });
  });

  it("refuses a customer session for the owner tenant, a deleting tenant, a signed-out browser and a cross-site post", async () => {
    const { deps, owner, a } = await setup();
    await expect(requireOwnerOrSessionTenant(pairReq(await customer(deps, owner.id)), deps, process.env)).rejects.toMatchObject({ status: 401 });
    const value = await customer(deps, a.id);
    await expect(requireOwnerOrSessionTenant(pairReq(value, {}), deps, process.env)).rejects.toMatchObject({ status: 403 });
    await expect(
      requireOwnerOrSessionTenant(pairReq(value, { origin: "https://evil.example", "sec-fetch-site": "cross-site" }), deps, process.env),
    ).rejects.toMatchObject({ status: 403 });
    const session = (await loadSession(deps.kv, value, SECRET, deps.clock()))!;
    await endWebSession(customerTenantDeps(deps, a), session, { key: KEY });
    await expect(requireOwnerOrSessionTenant(pairReq(value), deps, process.env)).rejects.toMatchObject({ status: 401 });
    const fresh = await customer(deps, a.id);
    await setTenantRecord(deps, a, { status: "deleting" });
    await expect(requireOwnerOrSessionTenant(pairReq(fresh), deps, process.env)).rejects.toMatchObject({ status: 401 });
  });

  it("the owner secret and an owner session still get the owner tenant", async () => {
    const { deps, owner } = await setup();
    process.env.OWNER_SECRET = "owner-secret-0123456789";
    try {
      const viaSecret = await requireOwnerOrSessionTenant(req("POST", "/api/devices/pair-code", { headers: { "x-owner-secret": "owner-secret-0123456789" } }), deps, process.env);
      expect(viaSecret).toMatchObject({ via: "secret" });
      expect(viaSecret.deps.tenant.id).toBe(owner.id);
      const { value } = await issueSession(deps.kv, SECRET, { tenantId: owner.id, now: deps.clock() });
      const viaSession = await requireOwnerOrSessionTenant(pairReq(value), deps, process.env);
      expect(viaSession).toMatchObject({ via: "session" });
      expect(viaSession.deps.tenant.id).toBe(owner.id);
      await expect(
        requireOwnerOrSessionTenant(req("POST", "/api/devices/pair-code", { headers: { "x-owner-secret": "wrong-secret-0123456789" } }), deps, process.env),
      ).rejects.toMatchObject({ status: 401 });
    } finally {
      delete process.env.OWNER_SECRET;
    }
  });
});
