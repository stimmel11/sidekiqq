import { afterEach, describe, expect, it, vi } from "vitest";
import { setDeps } from "@/lib/deps";
import { sha256 } from "@/lib/crypto";
import { executeTool, type ToolContext } from "@/lib/assistant/tools";
import { MAX_OPEN_CONNECTOR_REQUESTS, MAX_OPEN_CUSTOMER_CONNECTOR_REQUESTS, MAX_OPEN_QUEUED_CONNECTOR_REQUESTS } from "@/lib/connectors/requests";
import { globalKey, legacyOwnerPrefix } from "@/lib/platform/keys";
import { customerTenantDeps, ownerTenantDeps } from "@/lib/tenancy";
import type { Deps } from "@/lib/deps";
import type { QueuedConnectorRequest } from "@/lib/models";
import { GET } from "@/app/api/connector-requests/route";
import { PATCH } from "@/app/api/connector-requests/[id]/route";
import { makeDeps, NO_PARAMS, params, req, type TestDeps } from "./fakes";

/**
 * Accounts A3, connector-request queue (docs/WEBAPP.md §3.3): every tenant's requests land in the
 * platform queue `g:connreq` with sha256(tenantId) and the request text only. The owner sees all
 * of them; a customer sees only its own, in the customer view.
 */

const NOW = new Date("2026-12-17T10:00:00Z");
const OWNER = { "x-owner-secret": "test-owner-secret-0123456789" };
const PR = "https://github.com/stimmel11/sidekiqq/pull/90";
const spotify = { service: "Spotify", purpose: "Queue music while I drive.", category: "other" as const };
const QUEUE = () => globalKey("connreq");

afterEach(() => {
  setDeps(null);
  vi.restoreAllMocks();
});

function setup(): TestDeps {
  const deps = makeDeps({ now: NOW });
  setDeps(deps);
  return deps;
}

async function customer(deps: TestDeps) {
  const record = await deps.tenants.createCustomerTenant();
  return { record, cdeps: customerTenantDeps(deps, record) };
}

const ctx = (deps: Deps): ToolContext => ({ deps, now: NOW, device: "phone", actions: [], timeZone: "UTC" });

async function rawRows(deps: TestDeps): Promise<Record<string, string>> {
  return deps.kv.hgetall(QUEUE());
}

describe("customer requests land in the platform queue", () => {
  it("stores sha256(tenantId) and the request text only, nothing under the customer's prefix", async () => {
    const deps = setup();
    const { record, cdeps } = await customer(deps);
    const out = await executeTool("request_connector", spotify, ctx(cdeps));
    expect(out.isError).toBe(false);
    const body = JSON.parse(out.content);
    expect(body).toMatchObject({ logged: true, created: true, request: { service: "Spotify", status: "new", requestCount: 1 } });
    expect(body.note).toMatch(/SideKiqq team/);
    expect(body.note).not.toMatch(/owner/i);

    const rows = await rawRows(deps);
    const [raw] = Object.values(rows);
    expect(Object.keys(rows)).toHaveLength(1);
    expect(raw).not.toContain(record.id);
    expect(raw).not.toContain(record.prefix);
    expect(JSON.parse(raw!)).toMatchObject({ tenant: sha256(record.id), fromOwner: false, source: { kind: "voice", device: "phone" } });
    expect(await deps.kv.hgetall(`${record.prefix}:connector_requests`)).toEqual({});
  });

  it("the owner sees every tenant's rows; each customer sees only its own, without owner fields", async () => {
    const deps = setup();
    const a = await customer(deps);
    const b = await customer(deps);
    await deps.connectorRequests.add(spotify, { kind: "owner" }, deps.tenant);
    await executeTool("request_connector", { service: "Notion", purpose: "Read my notes." }, ctx(a.cdeps));
    deps.setNow(new Date(NOW.getTime() + 1000));
    await executeTool("request_connector", { service: "Slack", purpose: "Read my DMs." }, ctx(b.cdeps));

    const all = (await (await GET(req("GET", "/api/connector-requests", { headers: OWNER }), NO_PARAMS)).json()).items as QueuedConnectorRequest[];
    expect(all[0]?.service).toBe("Slack");
    expect(all.map((r) => r.service).sort()).toEqual(["Notion", "Slack", "Spotify"]);
    expect(all.find((r) => r.service === "Notion")).toMatchObject({ tenant: sha256(a.record.id), fromOwner: false });
    expect(all.find((r) => r.service === "Spotify")).toMatchObject({ fromOwner: true });

    // The owner annotates A's row; A still sees no note, PR link, hash or source.
    const notion = all.find((r) => r.service === "Notion")!;
    await deps.connectorRequests.update(notion.id, { status: "accepted", note: "Internal note" });
    await deps.connectorRequests.update(notion.id, { status: "in_review", prUrl: PR });
    const mineA = await deps.connectorRequests.listForTenant(a.cdeps.tenant);
    expect(mineA).toHaveLength(1);
    expect(Object.keys(mineA[0]!).sort()).toEqual(["category", "createdAt", "id", "purpose", "requestCount", "service", "status", "updatedAt"]);
    expect(mineA[0]).toMatchObject({ service: "Notion", status: "in_review" });
    expect(JSON.stringify(mineA)).not.toMatch(/Internal note|github|[0-9a-f]{64}/);

    expect((await deps.connectorRequests.listForTenant(b.cdeps.tenant)).map((r) => r.service)).toEqual(["Slack"]);
    expect((await deps.connectorRequests.listForTenant(deps.tenant)).map((r) => r.service)).toEqual(["Spotify"]);
  });

  it("de-duplicates per requester: the owner's and a customer's ask for one service are separate rows", async () => {
    const deps = setup();
    const a = await customer(deps);
    const b = await customer(deps);
    await deps.connectorRequests.add(spotify, { kind: "owner" }, deps.tenant);
    await deps.connectorRequests.add(spotify, { kind: "voice", device: "watch" }, a.cdeps.tenant);
    const again = await deps.connectorRequests.add({ ...spotify, service: "spotify" }, { kind: "voice", device: "watch" }, a.cdeps.tenant);
    expect(again).toMatchObject({ created: false, request: { requestCount: 2, tenant: sha256(a.record.id) } });
    const other = await deps.connectorRequests.add(spotify, { kind: "voice", device: "watch" }, b.cdeps.tenant);
    expect(other.created).toBe(true);
    const rows = await deps.connectorRequests.list();
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.fromOwner)?.requestCount).toBe(1);
  });

  it("reopening is checked against the same requester only", async () => {
    const deps = setup();
    const a = await customer(deps);
    const { request: mine } = await deps.connectorRequests.add(spotify, { kind: "owner" }, deps.tenant);
    await deps.connectorRequests.update(mine.id, { status: "declined" });
    await deps.connectorRequests.add(spotify, { kind: "voice", device: "phone" }, a.cdeps.tenant);
    // A customer's open Spotify row doesn't block the owner reopening their own.
    expect((await deps.connectorRequests.update(mine.id, { status: "new" })).status).toBe("new");
    await deps.connectorRequests.update(mine.id, { status: "declined" });
    await deps.connectorRequests.add(spotify, { kind: "owner" }, deps.tenant);
    await expect(deps.connectorRequests.update(mine.id, { status: "new" })).rejects.toMatchObject({ status: 409, reason: "already_open" });
  });

  it("the owner updates a customer's row through PATCH", async () => {
    const deps = setup();
    const a = await customer(deps);
    const { request } = await deps.connectorRequests.add(spotify, { kind: "voice", device: "phone" }, a.cdeps.tenant);
    const res = await PATCH(req("PATCH", `/api/connector-requests/${request.id}`, { headers: OWNER, body: { status: "accepted" } }), params({ id: request.id }));
    expect(res.status).toBe(200);
    expect((await res.json()).request).toMatchObject({ status: "accepted", tenant: sha256(a.record.id), fromOwner: false });
  });
});

describe("caps", () => {
  it("a customer has its own, smaller open cap; the owner's cap is separate", async () => {
    const deps = setup();
    const a = await customer(deps);
    for (let i = 0; i < MAX_OPEN_CUSTOMER_CONNECTOR_REQUESTS; i++) {
      await deps.connectorRequests.add({ service: `Service ${i}`, purpose: "x", category: "other" }, { kind: "voice", device: "phone" }, a.cdeps.tenant);
    }
    const out = await executeTool("request_connector", spotify, ctx(a.cdeps));
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/You already have/);
    expect(out.content.match(/\d+/g)).toEqual([String(MAX_OPEN_CUSTOMER_CONNECTOR_REQUESTS)]);
    // A repeat of an open request still counts up.
    await expect(
      deps.connectorRequests.add({ service: "service 2", purpose: "x", category: "other" }, { kind: "voice", device: "phone" }, a.cdeps.tenant),
    ).resolves.toMatchObject({ created: false });
    // Others are unaffected.
    await expect(deps.connectorRequests.add(spotify, { kind: "owner" }, deps.tenant)).resolves.toMatchObject({ created: true });
    const b = await customer(deps);
    await expect(deps.connectorRequests.add(spotify, { kind: "voice", device: "phone" }, b.cdeps.tenant)).resolves.toMatchObject({ created: true });
    expect(MAX_OPEN_CONNECTOR_REQUESTS).toBeGreaterThan(MAX_OPEN_CUSTOMER_CONNECTOR_REQUESTS);
  });

  it("the whole queue has a cap whose message names no count", async () => {
    const deps = setup();
    const a = await customer(deps);
    await deps.connectorRequests.add({ service: "Slack", purpose: "x", category: "other" }, { kind: "voice", device: "phone" }, a.cdeps.tenant);
    for (let i = 0; i < MAX_OPEN_QUEUED_CONNECTOR_REQUESTS; i++) {
      const row: QueuedConnectorRequest = {
        id: `creq_fill${i}`,
        service: `Fill ${i}`,
        serviceKey: `fill${i}`,
        purpose: "x",
        category: "other",
        status: "new",
        source: { kind: "voice", device: "phone" },
        requestCount: 1,
        createdAt: NOW.toISOString(),
        updatedAt: NOW.toISOString(),
        tenant: sha256(`other-${i}`),
        fromOwner: false,
      };
      await deps.kv.hset(QUEUE(), row.id, JSON.stringify(row));
    }
    const err = await deps.connectorRequests.add(spotify, { kind: "voice", device: "phone" }, a.cdeps.tenant).catch((e) => e);
    expect(err).toMatchObject({ status: 429, reason: "queue_full" });
    expect(String(err.message)).not.toMatch(/\d/);
    // Repeats still count.
    await expect(
      deps.connectorRequests.add({ service: "Slack", purpose: "x", category: "other" }, { kind: "voice", device: "phone" }, a.cdeps.tenant),
    ).resolves.toMatchObject({ created: false });
  });
});

describe("who is the owner", () => {
  it("the owner tenant (g:owner) and the legacy scope are the owner; their rows carry the owner's hash", async () => {
    const deps = setup();
    const owner = await deps.tenants.ensureOwnerTenant();
    const viaTenant = await ownerTenantDeps(deps);
    expect(viaTenant.tenant.id).toBe(owner.id);
    const r1 = await deps.connectorRequests.add(spotify, { kind: "voice", device: "phone" }, viaTenant.tenant);
    expect(r1.request).toMatchObject({ fromOwner: true, tenant: sha256(owner.id) });
    // The legacy scope (id null) de-duplicates with the owner tenant.
    const r2 = await deps.connectorRequests.add(spotify, { kind: "owner" }, deps.tenant);
    expect(r2).toMatchObject({ created: false, request: { id: r1.request.id, requestCount: 2 } });
    const tool = JSON.parse((await executeTool("request_connector", { service: "Notion", purpose: "x" }, ctx(viaTenant))).content);
    expect(tool.note).toMatch(/Tell the owner/);
  });

  it("the legacy scope before the owner record exists stores a null hash", async () => {
    const deps = setup();
    const { request } = await deps.connectorRequests.add(spotify, { kind: "owner" }, deps.tenant);
    expect(request).toMatchObject({ fromOwner: true, tenant: null });
  });

  it("a tenant is a customer when g:owner can't be read", async () => {
    const deps = setup();
    const a = await customer(deps);
    const get = deps.kv.get.bind(deps.kv);
    vi.spyOn(deps.kv, "get").mockImplementation(async (k: string) => {
      if (k === globalKey("owner")) throw new Error("redis down");
      return get(k);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { request } = await deps.connectorRequests.add(spotify, { kind: "voice", device: "phone" }, a.cdeps.tenant);
    expect(request).toMatchObject({ fromOwner: false, tenant: sha256(a.record.id) });
  });

  it("refuses an id-less scope on a customer prefix", async () => {
    const deps = setup();
    const a = await customer(deps);
    await expect(deps.connectorRequests.add(spotify, { kind: "owner" }, { id: null, prefix: a.record.prefix })).rejects.toMatchObject({ status: 400 });
    expect(await rawRows(deps)).toEqual({});
  });
});

describe("the owner's legacy rows are copied in once", () => {
  function legacyRow(id: string, service: string, status = "new") {
    return {
      id,
      service,
      serviceKey: service.toLowerCase(),
      purpose: "x",
      category: "other",
      status,
      source: { kind: "owner" },
      requestCount: 3,
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-02T00:00:00.000Z",
    };
  }
  const LEGACY = () => `${legacyOwnerPrefix()}:connector_requests`;

  it("keeps ids and fields, marks them the owner's, never overwrites a queued row, and runs once", async () => {
    const deps = setup();
    const owner = await deps.tenants.ensureOwnerTenant();
    await deps.kv.hset(LEGACY(), "creq_old1", JSON.stringify(legacyRow("creq_old1", "Spotify")));
    await deps.kv.hset(LEGACY(), "creq_old2", JSON.stringify(legacyRow("creq_old2", "Kroger", "declined")));
    await deps.kv.hset(LEGACY(), "creq_bad", "{not json");
    const queued = { ...legacyRow("creq_old2", "Kroger", "accepted"), tenant: sha256(owner.id), fromOwner: true };
    await deps.kv.hset(QUEUE(), "creq_old2", JSON.stringify(queued));
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const rows = await deps.connectorRequests.list();
    expect(rows.map((r) => r.id).sort()).toEqual(["creq_old1", "creq_old2"]);
    expect(rows.find((r) => r.id === "creq_old1")).toMatchObject({ service: "Spotify", requestCount: 3, fromOwner: true, tenant: sha256(owner.id) });
    expect(rows.find((r) => r.id === "creq_old2")?.status).toBe("accepted");
    expect(await deps.kv.get(globalKey("connreq", "imported"))).toBeTruthy();
    expect(await deps.kv.get(globalKey("connreq", "import-lock"))).toBeNull();
    // The legacy hash is left in place (rollback-safe).
    expect(Object.keys(await deps.kv.hgetall(LEGACY()))).toHaveLength(3);

    // Imported rows de-duplicate with new asks; a later legacy row is not imported again.
    const again = await deps.connectorRequests.add(spotify, { kind: "voice", device: "watch" }, deps.tenant);
    expect(again).toMatchObject({ created: false, request: { id: "creq_old1", requestCount: 4 } });
    await deps.kv.hset(LEGACY(), "creq_late", JSON.stringify(legacyRow("creq_late", "Late")));
    expect((await deps.connectorRequests.list()).map((r) => r.id)).not.toContain("creq_late");
  });

  it("skips while another caller holds the lock, then imports on a later call", async () => {
    const deps = setup();
    await deps.kv.hset(LEGACY(), "creq_old1", JSON.stringify(legacyRow("creq_old1", "Spotify")));
    await deps.kv.set(globalKey("connreq", "import-lock"), "someone-else", { exSeconds: 60 });
    expect(await deps.connectorRequests.list()).toEqual([]);
    expect(await deps.kv.get(globalKey("connreq", "import-lock"))).toBe("someone-else");
    await deps.kv.del(globalKey("connreq", "import-lock"));
    const rows = await deps.connectorRequests.list();
    expect(rows.map((r) => r.id)).toEqual(["creq_old1"]);
    expect(rows[0]).toMatchObject({ fromOwner: true, tenant: null });
  });

  it("a failed import doesn't block anyone: no marker, lock released, retried later", async () => {
    const deps = setup();
    const a = await customer(deps);
    await deps.kv.hset(LEGACY(), "creq_old1", JSON.stringify(legacyRow("creq_old1", "Spotify")));
    const spy = vi.spyOn(deps.tenants, "ownerTenantId").mockRejectedValue(new Error("redis down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(deps.connectorRequests.add(spotify, { kind: "voice", device: "phone" }, a.cdeps.tenant)).resolves.toMatchObject({ created: true });
    expect(await deps.kv.get(globalKey("connreq", "imported"))).toBeNull();
    expect(await deps.kv.get(globalKey("connreq", "import-lock"))).toBeNull();
    spy.mockRestore();
    const rows = await deps.connectorRequests.list();
    expect(rows.map((r) => r.id)).toContain("creq_old1");
    expect(await deps.kv.get(globalKey("connreq", "imported"))).toBeTruthy();
  });

  it("PATCH finds a legacy row by its old id", async () => {
    const deps = setup();
    await deps.kv.hset(LEGACY(), "creq_old1", JSON.stringify(legacyRow("creq_old1", "Spotify")));
    const res = await PATCH(req("PATCH", "/api/connector-requests/creq_old1", { headers: OWNER, body: { status: "accepted" } }), params({ id: "creq_old1" }));
    expect(res.status).toBe(200);
    expect((await res.json()).request).toMatchObject({ id: "creq_old1", status: "accepted", fromOwner: true });
  });
});
