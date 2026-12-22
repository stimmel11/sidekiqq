import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDeps } from "@/lib/deps";
import { authenticatePrincipal, resolveDevice } from "@/lib/auth";
import { sha256 } from "@/lib/crypto";
import { SESSION_COOKIE } from "@/lib/dashboard/session";
import { loadSession } from "@/lib/platform/sessions";
import { signSession } from "./session-helpers";
import { DeviceTokenIndex } from "@/lib/platform/device-tokens";
import { globalKey } from "@/lib/platform/keys";
import { customerTenantDeps, ownerTenantDeps, resolveDeviceToken } from "@/lib/tenancy";
import { GET as listCommitments } from "@/app/api/commitments/route";
import { POST as completeCommitment } from "@/app/api/commitments/[id]/complete/route";
import { endWebSession } from "@/lib/dashboard/web-device";
import { tenantPrefixFor } from "@/lib/platform/keys";
import { GET as listFollowups } from "@/app/api/followups/route";
import { POST as discard } from "@/app/api/drafts/[id]/discard/route";
import { POST as pair } from "@/app/api/devices/pair/route";
import { makeDeps, NO_PARAMS, params, req, type TestDeps } from "./fakes";

/**
 * Accounts slice A2-i (docs/WEBAPP.md §3.1–3.2, §4): the global device-token index and
 * principals that resolve their tenant. The owner's pre-A2 devices keep working through the
 * legacy fallback; a customer's token only ever reads that customer's prefix.
 */

const KEY = randomBytes(32);
const SESSION_SECRET = "test-session-secret-0123456789abcdef";
const SAME = { origin: "http://localhost:3000", "sec-fetch-site": "same-origin" };

beforeEach(() => {
  process.env.SESSION_SECRET = SESSION_SECRET;
  process.env.TOKEN_ENCRYPTION_KEY = KEY.toString("base64");
});
afterEach(() => {
  delete process.env.SESSION_SECRET;
  delete process.env.TOKEN_ENCRYPTION_KEY;
  vi.restoreAllMocks();
});

const devtokKey = (token: string) => globalKey("devtok", sha256(token));

async function entry(deps: TestDeps, token: string) {
  const raw = await deps.kv.get(devtokKey(token));
  return raw === null ? null : JSON.parse(raw);
}

async function customer(deps: TestDeps) {
  const record = await deps.tenants.createCustomerTenant();
  return { record, cdeps: customerTenantDeps(deps, record) };
}

const commitment = (what: string) => ({ who: "Stimmel", what, source: { kind: "voice" as const }, confidence: "CONFIRMED" as const });

async function commitmentsAs(token: string) {
  const res = await listCommitments(req("GET", "/api/commitments", { token }), NO_PARAMS);
  return { status: res.status, body: (await res.json()) as { items?: { what: string }[] } };
}

describe("DeviceTokenIndex", () => {
  it("round-trips entries, refuses bad hashes, and treats unreadable entries as missing", async () => {
    const deps = makeDeps();
    const index = new DeviceTokenIndex(deps.kv);
    const h = sha256("skq_a");
    const tenantId = (await deps.tenants.createCustomerTenant()).id;
    await index.put(h, { tenantId, deviceId: "dev_1" });
    expect(await index.get(h)).toEqual({ tenantId, deviceId: "dev_1" });
    await expect(index.get("not-a-hash")).rejects.toThrow(/hash/);
    await expect(index.put(h, { tenantId: "t_bad", deviceId: "dev_1" })).rejects.toThrow();
    await deps.kv.set(globalKey("devtok", h), "{not json");
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await index.get(h)).toBeNull();
    expect(err).toHaveBeenCalled();
  });

  it("put with nx never replaces an entry; delIfMatches only removes this device's entry", async () => {
    const deps = makeDeps();
    const index = new DeviceTokenIndex(deps.kv);
    const h = sha256("skq_b");
    const a = (await deps.tenants.createCustomerTenant()).id;
    const b = (await deps.tenants.createCustomerTenant()).id;
    await index.put(h, { tenantId: a, deviceId: "dev_a" });
    expect(await index.put(h, { tenantId: b, deviceId: "dev_b" }, { nx: true })).toBe(false);
    expect(await index.get(h)).toEqual({ tenantId: a, deviceId: "dev_a" });
    await index.delIfMatches(h, { deviceId: "dev_b" });
    await index.delIfMatches(h, { deviceId: "dev_a", tenantId: b });
    expect(await index.get(h)).not.toBeNull();
    await index.delIfMatches(h, { deviceId: "dev_a", tenantId: null });
    expect(await index.get(h)).toBeNull();
  });
});

describe("owner devices", () => {
  it("a device paired after A2 gets a global entry for the owner tenant and authenticates through it", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { code } = await deps.repos.pairing.issue(600, "Pixel");
    const res = await pair(req("POST", "/api/devices/pair", { body: { code, device: "phone" } }));
    expect(res.status).toBe(200);
    const { token, deviceId } = (await res.json()) as { token: string; deviceId: string };
    const ownerId = await deps.tenants.ownerTenantId();
    expect(ownerId).toMatch(/^t_/);
    expect(await entry(deps, token)).toEqual({ tenantId: ownerId, deviceId });
    // The per-prefix index is still written, so a rollback keeps the device working.
    expect(await deps.repos.devices.findByToken(token)).toMatchObject({ id: deviceId });

    await deps.repos.commitments.add(commitment("Owner item"));
    const r = await commitmentsAs(token);
    expect(r.status).toBe(200);
    expect(r.body.items!.map((c) => c.what)).toEqual(["Owner item"]);
    const resolved = await resolveDevice(req("GET", "/api/top5", { token }), deps);
    expect(resolved.deps.tenant.id).toBe(ownerId);
  });

  it("a pre-A2 device (no global entry) authenticates via the legacy index once and is backfilled", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { token, device } = await deps.repos.devices.create("watch");
    expect(await entry(deps, token)).toBeNull();
    expect(await deps.tenants.ownerTenantId()).toBeNull();

    const res = await listFollowups(req("GET", "/api/followups", { token }), NO_PARAMS);
    expect(res.status).toBe(200);
    const ownerId = await deps.tenants.ownerTenantId();
    expect(ownerId).toMatch(/^t_/);
    expect(await entry(deps, token)).toEqual({ tenantId: ownerId, deviceId: device.id });

    // Next time the global entry is used: the legacy index alone is no longer needed.
    await deps.kv.del(`t:devtok:${sha256(token)}`);
    expect((await listFollowups(req("GET", "/api/followups", { token }), NO_PARAMS)).status).toBe(200);
  });

  it("revoking an owner device removes its global entry and the token stops working", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const owner = await ownerTenantDeps(deps);
    const { token, device } = await owner.repos.devices.create("phone");
    expect(await entry(deps, token)).not.toBeNull();
    // Revoked through the legacy scope (as sign-out and other owner code paths do).
    await deps.repos.devices.revoke(device.id);
    expect(await entry(deps, token)).toBeNull();
    expect((await commitmentsAs(token)).status).toBe(401);
  });

  it("a stale global entry for a revoked device never authenticates, and the backfill doesn't repoint it", async () => {
    const deps = makeDeps();
    const owner = await ownerTenantDeps(deps);
    const { token, device } = await owner.repos.devices.create("phone");
    // Simulate a rollback-era revoke that only cleared the per-prefix index.
    await deps.repos.devices.revoke(device.id);
    await new DeviceTokenIndex(deps.kv).put(sha256(token), { tenantId: owner.tenant.id!, deviceId: device.id });
    expect(await resolveDeviceToken(deps, token)).toBeNull();
  });

  it("keeps working on the legacy scope when the owner tenant record is unreadable, without writing the index", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { token } = await deps.repos.devices.create("phone");
    await deps.kv.set(globalKey("owner"), "garbage");
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await commitmentsAs(token)).status).toBe(200);
    expect(err).toHaveBeenCalled();
    expect(await entry(deps, token)).toBeNull();
    const resolved = await resolveDeviceToken(deps, token);
    expect(resolved?.deps.tenant.id).toBeNull();
  });

  it("the dashboard session resolves to the owner tenant, and its browser device gets a global entry", async () => {
    const deps = makeDeps();
    const t = await signSession(deps, SESSION_SECRET);
    expect(await loadSession(deps.kv, t.value, SESSION_SECRET, deps.clock())).not.toBeNull();
    const p = await authenticatePrincipal(req("GET", "/api/drafts", { headers: { cookie: `${SESSION_COOKIE}=${t.value}` } }), deps, { key: KEY });
    const ownerId = await deps.tenants.ownerTenantId();
    expect(p.via).toBe("session");
    expect(p.deps.tenant.id).toBe(ownerId);
    const index = new DeviceTokenIndex(deps.kv);
    expect(await index.get(p.device.tokenHash)).toEqual({ tenantId: ownerId, deviceId: p.device.id });
  });
});

describe("review follow-ups", () => {
  it("retries an unreadable owner record at most once a minute instead of on every request", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { token } = await deps.repos.devices.create("phone");
    await deps.kv.set(globalKey("owner"), "garbage");
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const ensure = vi.spyOn(deps.tenants, "ensureOwnerTenant");
    for (let i = 0; i < 3; i++) expect((await commitmentsAs(token)).status).toBe(200);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(err).toHaveBeenCalledTimes(1);
  });

  it("builds the owner's deps from its record once the owner has moved off the legacy prefix", async () => {
    const deps = makeDeps();
    const rec = await deps.tenants.ensureOwnerTenant();
    // As after the optional §3.2 move: the record now names the owner's own t: prefix.
    await deps.kv.set(globalKey("tenant", rec.id), JSON.stringify({ ...rec, prefix: tenantPrefixFor(rec.id) }));
    const owner = await ownerTenantDeps(deps);
    expect(owner.tenant).toEqual({ id: rec.id, prefix: tenantPrefixFor(rec.id) });
    await owner.repos.commitments.add(commitment("Moved item"));
    expect(await deps.repos.commitments.list("all")).toEqual([]);
  });

  it("repairs an unreadable global entry for a live owner device, so the fallback runs once", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { token, device } = await deps.repos.devices.create("phone");
    await deps.kv.set(devtokKey(token), "{broken");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await commitmentsAs(token)).status).toBe(200);
    expect(await entry(deps, token)).toEqual({ tenantId: await deps.tenants.ownerTenantId(), deviceId: device.id });
  });

  it("revokes the new device when the global index write fails", async () => {
    const deps = makeDeps();
    const owner = await ownerTenantDeps(deps);
    vi.spyOn(DeviceTokenIndex.prototype, "put").mockRejectedValueOnce(new Error("kv down"));
    await expect(owner.repos.devices.create("phone")).rejects.toThrow(/kv down/);
    const all = await deps.repos.devices.list();
    expect(all).toHaveLength(1);
    expect(all[0]!.revoked).toBe(true);
    expect(deps.kv.keys().filter((k) => k.startsWith("t:devtok:"))).toEqual([]);
  });

  it("signing a browser out through the legacy scope removes its device's global entry", async () => {
    const deps = makeDeps();
    const t = await signSession(deps, SESSION_SECRET);
    const session = t.session;
    const p = await authenticatePrincipal(req("GET", "/api/drafts", { headers: { cookie: `${SESSION_COOKIE}=${t.value}` } }), deps, { key: KEY });
    const index = new DeviceTokenIndex(deps.kv);
    expect(await index.get(p.device.tokenHash)).not.toBeNull();
    await endWebSession(deps, session, { key: KEY });
    expect(await index.get(p.device.tokenHash)).toBeNull();
  });
});

describe("customer tenants", () => {
  it("a customer's write lands under the customer's prefix and can't touch the owner's records", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { record, cdeps } = await customer(deps);
    const { token } = await cdeps.repos.devices.create("phone");
    const mine = (await cdeps.repos.commitments.add(commitment("Customer item"))).commitment;
    const owners = (await deps.repos.commitments.add(commitment("Owner item"))).commitment;
    const ok = await completeCommitment(req("POST", `/api/commitments/${mine.id}/complete`, { token }), params({ id: mine.id }));
    expect(ok.status).toBe(200);
    expect((await cdeps.repos.commitments.list("all")).find((c) => c.what === "Customer item")).toMatchObject({ status: "done" });
    const refused = await completeCommitment(req("POST", `/api/commitments/${owners.id}/complete`, { token }), params({ id: owners.id }));
    expect(refused.status).toBe(404);
    expect((await deps.repos.commitments.list("all")).find((c) => c.what === "Owner item")).toMatchObject({ status: "open" });
    // Everything the customer's requests wrote is under its own prefix or the platform's g: keys.
    for (const k of deps.kv.keys()) {
      if (k.startsWith("t:")) continue; // the owner's test prefix
      expect(k.startsWith(`${record.prefix}:`) || k.startsWith("sk:g:")).toBe(true);
    }
  });

  it("a customer's token reads only the customer's prefix", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { record, cdeps } = await customer(deps);
    expect(cdeps.tenant).toEqual({ id: record.id, prefix: record.prefix });
    const { token, device } = await cdeps.repos.devices.create("phone");
    expect(await entry(deps, token)).toEqual({ tenantId: record.id, deviceId: device.id });

    await deps.repos.commitments.add(commitment("Owner secret plan"));
    await cdeps.repos.commitments.add(commitment("Customer item"));
    const r = await commitmentsAs(token);
    expect(r.status).toBe(200);
    expect(r.body.items!.map((c) => c.what)).toEqual(["Customer item"]);

    // An owner's device token sees only the owner's data.
    const owner = await ownerTenantDeps(deps);
    const { token: ownerToken } = await owner.repos.devices.create("phone");
    expect((await commitmentsAs(ownerToken)).body.items!.map((c) => c.what)).toEqual(["Owner secret plan"]);

    // The customer's device record lives under the customer's prefix only.
    expect(await deps.repos.devices.get(device.id)).toBeNull();
    const resolved = await resolveDevice(req("GET", "/api/top5", { token }), deps);
    expect(resolved.deps.tenant.id).toBe(record.id);
    expect(resolved.deps.repos.devices).not.toBe(deps.repos.devices);
  });

  it("a customer's token can't act on the owner's drafts by id", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { cdeps } = await customer(deps);
    const { token } = await cdeps.repos.devices.create("phone");
    const draft = await deps.repos.drafts.create({ to: ["a@example.com"], subject: "Hi", body: "Owner draft" });
    const res = await discard(req("POST", `/api/drafts/${draft.id}/discard`, { token }), params({ id: draft.id }));
    expect(res.status).toBe(404);
    expect((await deps.repos.drafts.get(draft.id))?.status).toBe("pending");
  });

  it("without a global entry a customer's token is refused: the legacy fallback only reads the owner's index", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { cdeps } = await customer(deps);
    const { token } = await cdeps.repos.devices.create("phone");
    await deps.kv.del(devtokKey(token));
    // The customer's own per-prefix index still has it, but auth never looks there without the global entry.
    expect(await cdeps.repos.devices.findByToken(token)).not.toBeNull();
    expect((await commitmentsAs(token)).status).toBe(401);
  });

  it("revoked devices, tenants being deleted and forged entries are refused", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { record, cdeps } = await customer(deps);

    const revoked = await cdeps.repos.devices.create("phone");
    await cdeps.repos.devices.revoke(revoked.device.id);
    expect(await entry(deps, revoked.token)).toBeNull();
    expect((await commitmentsAs(revoked.token)).status).toBe(401);

    // A forged entry that points a random token at a real device fails the token-hash check.
    const real = await cdeps.repos.devices.create("watch");
    const forged = "skq_forged_token_value";
    await new DeviceTokenIndex(deps.kv).put(sha256(forged), { tenantId: record.id, deviceId: real.device.id });
    expect((await commitmentsAs(forged)).status).toBe(401);

    // An entry naming an owner device under a customer tenant id finds nothing there.
    const owner = await ownerTenantDeps(deps);
    const ownerDev = await owner.repos.devices.create("phone");
    await deps.kv.set(devtokKey(ownerDev.token), JSON.stringify({ tenantId: record.id, deviceId: ownerDev.device.id }));
    await deps.kv.del(`t:devtok:${sha256(ownerDev.token)}`);
    expect((await commitmentsAs(ownerDev.token)).status).toBe(401);

    // A tenant being deleted can't authenticate.
    expect((await commitmentsAs(real.token)).status).toBe(200);
    await deps.kv.set(globalKey("tenant", record.id), JSON.stringify({ ...record, status: "deleting" }));
    expect((await commitmentsAs(real.token)).status).toBe(401);
  });

  it("an entry for an unknown tenant id is refused", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const { record, cdeps } = await customer(deps);
    const { token } = await cdeps.repos.devices.create("phone");
    await deps.kv.del(globalKey("tenant", record.id));
    expect((await commitmentsAs(token)).status).toBe(401);
  });

  it("customerTenantDeps refuses the owner record", async () => {
    const deps = makeDeps();
    const owner = await deps.tenants.ensureOwnerTenant();
    expect(() => customerTenantDeps(deps, owner)).toThrow(/customer/);
  });
});
