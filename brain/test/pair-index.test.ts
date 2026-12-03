import { afterEach, describe, expect, it, vi } from "vitest";
import { setDeps } from "@/lib/deps";
import { sha256 } from "@/lib/crypto";
import { globalKey } from "@/lib/platform/keys";
import { PairCodeIndex, pairCodes } from "@/lib/platform/pair-codes";
import { issueOwnerPairCode, issuePairCode, redeemPairCode } from "@/lib/pairing";
import { customerTenantDeps, ownerTenantDeps, resolveDeviceToken } from "@/lib/tenancy";
import { tenantPrefixFor } from "@/lib/platform/keys";
import { GET as listCommitments } from "@/app/api/commitments/route";
import { POST as pairCode } from "@/app/api/devices/pair-code/route";
import { POST as pair } from "@/app/api/devices/pair/route";
import { makeDeps, NO_PARAMS, req, type TestDeps } from "./fakes";

/**
 * Accounts slice A2-ii (docs/WEBAPP.md §3.1): pairing codes live in the global `g:pair` index and
 * name the tenant the new device joins. The owner's codes from before A2-ii still redeem from the
 * legacy prefix; nothing else ever pairs a device into the owner tenant.
 */

const OWNER_SECRET = "test-owner-secret-0123456789";

afterEach(() => {
  delete process.env.OWNER_SECRET;
  vi.restoreAllMocks();
});

const pairKey = (code: string) => globalKey("pair", sha256(code));

async function pairWith(code: string, device = "phone", ip = "1.1.1.1") {
  const res = await pair(req("POST", "/api/devices/pair", { body: { code, device }, headers: { "x-forwarded-for": ip } }));
  return { status: res.status, body: (await res.json()) as { token?: string; deviceId?: string; error?: string; code?: string } };
}

async function customer(deps: TestDeps) {
  const record = await deps.tenants.createCustomerTenant();
  return { record, cdeps: customerTenantDeps(deps, record) };
}

const commitment = (what: string) => ({ who: "Stimmel", what, source: { kind: "voice" as const }, confidence: "CONFIRMED" as const });

describe("PairCodeIndex", () => {
  it("stores only the code's hash, with the tenant and label, and a TTL", async () => {
    const deps = makeDeps();
    const tenantId = (await deps.tenants.createCustomerTenant()).id;
    const index = new PairCodeIndex(deps.kv, deps.clock);
    const { code, expiresAt } = await index.issue(tenantId, 600, "Pixel");
    expect(code).toMatch(/^\d{6}$/);
    expect(expiresAt).toBe(new Date(deps.clock().getTime() + 600_000).toISOString());
    expect(JSON.parse((await deps.kv.get(pairKey(code)))!)).toEqual({ tenantId, label: "Pixel" });
    expect(deps.kv.keys().some((k) => k.includes(code))).toBe(false);

    deps.setNow(new Date(deps.clock().getTime() + 601_000));
    expect(await index.consume(code)).toBeNull();
  });

  it("consumes once, rejects malformed codes, and refuses bad tenant ids or labels at issue", async () => {
    const deps = makeDeps();
    const tenantId = (await deps.tenants.createCustomerTenant()).id;
    const index = new PairCodeIndex(deps.kv, deps.clock);
    const { code } = await index.issue(tenantId, 600);
    expect(await index.consume("12345")).toBeNull();
    expect(await index.consume(code)).toEqual({ tenantId, label: null });
    expect(await index.consume(code)).toBeNull();
    await expect(index.issue("t_bad", 600)).rejects.toThrow();
    await expect(index.issue(tenantId, 600, "x".repeat(65))).rejects.toThrow();
  });

  it("an unreadable entry never pairs, is logged, and is destroyed", async () => {
    const deps = makeDeps();
    const index = new PairCodeIndex(deps.kv, deps.clock);
    await deps.kv.set(pairKey("424242"), "{not json");
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await index.consume("424242")).toBeNull();
    expect(err).toHaveBeenCalled();
    expect(await deps.kv.get(pairKey("424242"))).toBeNull();
  });

  it("retries a clashing code and gives up after five clashes", async () => {
    const deps = makeDeps();
    const tenantId = (await deps.tenants.createCustomerTenant()).id;
    const index = new PairCodeIndex(deps.kv, deps.clock);
    const set = vi.spyOn(deps.kv, "set").mockResolvedValue(false);
    await expect(index.issue(tenantId, 600)).rejects.toThrow(/unique/);
    expect(set).toHaveBeenCalledTimes(5);
  });
});

describe("owner codes", () => {
  it("POST /api/devices/pair-code mints a global code for the owner tenant; it pairs once into the owner tenant", async () => {
    process.env.OWNER_SECRET = OWNER_SECRET;
    const deps = makeDeps();
    setDeps(deps);
    const res = await pairCode(req("POST", "/api/devices/pair-code", { headers: { "x-owner-secret": OWNER_SECRET }, body: { label: "Galaxy Watch" } }), NO_PARAMS);
    expect(res.status).toBe(200);
    const { code } = (await res.json()) as { code: string };
    const ownerId = await deps.tenants.ownerTenantId();
    expect(ownerId).toMatch(/^t_/);
    expect(JSON.parse((await deps.kv.get(pairKey(code)))!)).toEqual({ tenantId: ownerId, label: "Galaxy Watch" });
    // Nothing under the legacy per-prefix key.
    expect(await deps.kv.get(`t:pair:${sha256(code)}`)).toBeNull();

    const first = await pairWith(code, "watch");
    expect(first.status).toBe(200);
    const device = await deps.repos.devices.get(first.body.deviceId!);
    expect(device).toMatchObject({ kind: "watch", name: "Galaxy Watch" });
    const resolved = await resolveDeviceToken(deps, first.body.token!);
    expect(resolved?.deps.tenant.id).toBe(ownerId);

    const second = await pairWith(code, "watch");
    expect(second.status).toBe(401);
    expect(second.body.code).toBe("invalid_code");
  });

  it("a legacy owner code minted before A2-ii still pairs into the owner tenant, once", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { code } = await deps.repos.pairing.issue(600, "Old code");
    const r = await pairWith(code);
    expect(r.status).toBe(200);
    const ownerId = await deps.tenants.ownerTenantId();
    expect((await resolveDeviceToken(deps, r.body.token!))?.deps.tenant.id).toBe(ownerId);
    expect(await deps.repos.devices.get(r.body.deviceId!)).toMatchObject({ name: "Old code" });
    expect((await pairWith(code)).status).toBe(401);
  });

  it("falls back to a legacy code when the owner tenant record is unreadable, and that code still pairs", async () => {
    const deps = makeDeps();
    setDeps(deps);
    await deps.kv.set(globalKey("owner"), "garbage");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { code } = await issueOwnerPairCode(deps, 600);
    expect(await deps.kv.get(pairKey(code))).toBeNull();
    expect(await deps.kv.get(`t:pair:${sha256(code)}`)).not.toBeNull();
    const r = await pairWith(code);
    expect(r.status).toBe(200);
    expect(await deps.repos.devices.get(r.body.deviceId!)).not.toBeNull();
  });

  it("global codes expire", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { code } = await issueOwnerPairCode(deps, 600);
    deps.setNow(new Date(deps.clock().getTime() + 601_000));
    expect((await pairWith(code)).status).toBe(401);
  });
});

describe("customer codes", () => {
  it("pair the device into that customer's prefix only; its token reads only that customer's data", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { record, cdeps } = await customer(deps);
    await deps.repos.commitments.add(commitment("Owner item"));
    await cdeps.repos.commitments.add(commitment("Customer item"));

    const { code } = await issuePairCode(deps, cdeps, 600, "Their phone");
    expect(JSON.parse((await deps.kv.get(pairKey(code)))!)).toEqual({ tenantId: record.id, label: "Their phone" });

    const r = await pairWith(code);
    expect(r.status).toBe(200);
    const { token, deviceId } = r.body as { token: string; deviceId: string };
    expect(await cdeps.repos.devices.get(deviceId)).toMatchObject({ name: "Their phone" });
    expect(await deps.repos.devices.get(deviceId)).toBeNull();
    expect((await resolveDeviceToken(deps, token))?.deps.tenant.id).toBe(record.id);

    const res = await listCommitments(req("GET", "/api/commitments", { token }), NO_PARAMS);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { what: string }[] };
    expect(body.items.map((c) => c.what)).toEqual(["Customer item"]);
  });

  it("a code for a tenant that is being deleted, or that doesn't exist, pairs nothing and is used up", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { record, cdeps } = await customer(deps);
    const { code } = await issuePairCode(deps, cdeps, 600);
    await deps.kv.set(globalKey("tenant", record.id), JSON.stringify({ ...record, status: "deleting" }));
    expect((await pairWith(code)).status).toBe(401);
    expect(await deps.kv.get(pairKey(code))).toBeNull();
    expect(await cdeps.repos.devices.list()).toEqual([]);

    // A forged entry naming a tenant id that has no record.
    await deps.kv.set(pairKey("135790"), JSON.stringify({ tenantId: "t_aaaaaaaaaaaaaaaaaaaaaaaaaa", label: null }));
    expect(await redeemPairCode(deps, "135790")).toBeNull();
    expect(await deps.repos.devices.list()).toEqual([]);
  });

  it("never mints a global code whose digits are live as a legacy owner code, or the other way round", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { record, cdeps } = await customer(deps);
    // A legacy owner code 111111 is live (minted before A2-ii, or while the owner record was unreadable).
    await deps.kv.set(`t:pair:${sha256("111111")}`, JSON.stringify({ label: null }), { exSeconds: 600 });
    const next = vi.spyOn(pairCodes, "next").mockReturnValueOnce("111111").mockReturnValueOnce("222222");
    const { code } = await issuePairCode(deps, cdeps, 600);
    expect(code).toBe("222222");
    expect(next).toHaveBeenCalledTimes(2);

    // The legacy code still pairs into the owner tenant; the customer's code into the customer.
    const owner = await pairWith("111111");
    expect(owner.status).toBe(200);
    expect(await deps.repos.devices.get(owner.body.deviceId!)).not.toBeNull();
    const cust = await pairWith("222222");
    expect((await resolveDeviceToken(deps, cust.body.token!))?.deps.tenant.id).toBe(record.id);

    // Legacy minting (owner record unreadable) skips digits live in g:pair.
    await deps.kv.set(pairKey("333333"), JSON.stringify({ tenantId: record.id, label: null }), { exSeconds: 600 });
    await deps.kv.set(globalKey("owner"), "garbage");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    next.mockReset().mockReturnValueOnce("333333").mockReturnValueOnce("444444");
    // A fresh base (new process): the owner record isn't cached and now reads as unreadable.
    const fresh = { ...deps };
    expect((await issueOwnerPairCode(fresh, 600)).code).toBe("444444");
    expect(await deps.kv.get(`t:pair:${sha256("444444")}`)).not.toBeNull();
  });

  it("refuses to mint a legacy code for deps that have no tenant id and are not the owner's legacy scope", async () => {
    const deps = makeDeps();
    const stray = { ...deps, tenant: { id: null, prefix: "other" } };
    await expect(issuePairCode(deps, stray as never, 600)).rejects.toThrow(/tenant id/);
  });
});

describe("owner tenant edge cases", () => {
  it("a global owner code redeemed while the owner record is unreadable pairs nothing (fails closed)", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { code } = await issueOwnerPairCode(deps, 600);
    await deps.kv.set(globalKey("owner"), "garbage");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    // A fresh base (new process), so the owner record isn't cached.
    setDeps({ ...deps });
    expect((await pairWith(code)).status).toBe(401);
    expect(await deps.repos.devices.list()).toEqual([]);
  });

  it("once the owner has moved to its own t: prefix, global owner codes pair there", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const rec = await deps.tenants.ensureOwnerTenant();
    await deps.kv.set(globalKey("tenant", rec.id), JSON.stringify({ ...rec, prefix: tenantPrefixFor(rec.id) }));
    const { code } = await issueOwnerPairCode(deps, 600, "Moved");
    const r = await pairWith(code);
    expect(r.status).toBe(200);
    const moved = await ownerTenantDeps(deps);
    expect(await moved.repos.devices.get(r.body.deviceId!)).toMatchObject({ name: "Moved" });
    expect(await deps.repos.devices.get(r.body.deviceId!)).toBeNull();
    expect((await resolveDeviceToken(deps, r.body.token!))?.deps.tenant.id).toBe(rec.id);
  });
});

describe("pair route rate limit", () => {
  it("counts attempts per IP under g:rl:pair, not under any tenant prefix", async () => {
    const deps = makeDeps();
    setDeps(deps);
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await pairWith("000000", "phone", "9.9.9.9")).status;
    expect(last).toBe(429);
    expect(await deps.kv.get(globalKey("rl", "pair", sha256("9.9.9.9")))).toBe("11");
    expect(deps.kv.keys().some((k) => k.startsWith("t:pairattempts"))).toBe(false);
    // Another IP is unaffected.
    expect((await pairWith("000000", "phone", "8.8.8.8")).status).toBe(401);
  });
});
