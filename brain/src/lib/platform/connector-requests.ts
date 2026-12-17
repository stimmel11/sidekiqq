import { randomBytes } from "node:crypto";
import type { KV } from "../kv";
import { sha256 } from "../crypto";
import {
  CLOSED_CONNECTOR_REQUEST_STATUSES,
  ConnectorRequestSchema,
  QueuedConnectorRequestSchema,
  type ConnectorRequestStatus,
  type CreateConnectorRequest,
  type CustomerConnectorRequest,
  type DeviceKind,
  type QueuedConnectorRequest,
  type UpdateConnectorRequest,
} from "../models";
import {
  CONNECTOR_REQUEST_TRANSITIONS,
  ConnectorRequestError,
  MAX_OPEN_CONNECTOR_REQUESTS,
  MAX_OPEN_CUSTOMER_CONNECTOR_REQUESTS,
  MAX_OPEN_QUEUED_CONNECTOR_REQUESTS,
  serviceKey,
} from "../connectors/requests";
import { newId } from "../util";
import { Collection } from "../repos/collection";
import { globalKey, isCustomerTenantPrefix, legacyOwnerPrefix } from "./keys";
import type { TenantRegistry } from "./tenants";

/**
 * The platform connector-request queue (docs/WEBAPP.md §3.3, accounts slice A3; docs/CONNECTOR_REQUESTS.md).
 *
 *   g:connreq                  hash: request id → QueuedConnectorRequest
 *   g:connreq:imported         set once the owner's legacy rows were copied in
 *   g:connreq:import-lock      short lock while copying (SET NX, 60 s)
 *
 * Every tenant's "request a connector" asks land here, so the owner (and through the owner, the
 * build crew) sees all of them without reading any tenant's data. A row holds the request text and
 * `sha256(tenantId)` only; `fromOwner` marks the owner's own rows. A customer sees only its own
 * rows, through `listForTenant`, and only the fields in `CustomerConnectorRequest`. Only the owner
 * changes a row's status. Pure bookkeeping: nothing here builds, connects or enables a connector.
 *
 * Before this queue, requests lived per tenant prefix (`<prefix>:connector_requests`). Only the owner
 * could have any (customers can't sign in yet), so the owner's legacy rows are copied in once, keeping
 * their ids. The legacy hash is left in place (rollback-safe) and no longer written.
 *
 * De-duplication is per requester and read-then-write, not atomic: two simultaneous asks for the
 * same service from one tenant could add two rows (the owner declines the extra one). The same can
 * happen once for the owner if they ask for a service with an open legacy row while another caller
 * holds the 60 s import lock on the very first queue call.
 *
 * Closed rows (live, declined) are never trimmed yet; every call reads the whole hash. Fine at
 * today's scale; trim old closed rows before cron fan-out / per-tenant limits (A5/A6).
 */

export type ConnectorRequestSource = { kind: "voice"; device: DeviceKind } | { kind: "owner" };

/** Who is asking: the tenant scope of the request (`TenantDeps.tenant`). `id` null = the legacy owner scope. */
export interface RequesterScope {
  id: string | null;
  prefix: string;
}

interface Requester {
  fromOwner: boolean;
  tenant: string | null;
}

const LEGACY_COLLECTION = "connector_requests";
const IMPORT_LOCK_SECONDS = 60;

const isOpen = (r: { status: ConnectorRequestStatus }) => !CLOSED_CONNECTOR_REQUEST_STATUSES.includes(r.status);
/** Statuses that point at a pull request, so they need `prUrl`. */
const NEEDS_PR: readonly ConnectorRequestStatus[] = ["in_review", "live"];

/** Same requester: both the owner's, or both from one customer tenant. */
function sameRequester(a: Requester, b: Requester): boolean {
  return a.fromOwner ? b.fromOwner : !b.fromOwner && a.tenant !== null && a.tenant === b.tenant;
}

export function customerView(r: QueuedConnectorRequest): CustomerConnectorRequest {
  return {
    id: r.id,
    service: r.service,
    purpose: r.purpose,
    category: r.category,
    status: r.status,
    requestCount: r.requestCount,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export class ConnectorRequestQueue {
  private readonly col: Collection<QueuedConnectorRequest>;

  constructor(
    private readonly kv: KV,
    private readonly tenants: TenantRegistry,
    private readonly clock: () => Date = () => new Date(),
  ) {
    const key = globalKey("connreq");
    const cut = key.lastIndexOf(":");
    this.col = new Collection(kv, key.slice(0, cut), key.slice(cut + 1), QueuedConnectorRequestSchema);
  }

  /**
   * Who `scope` is. The legacy owner scope (id null) and the legacy prefix (only the owner may use it)
   * are the owner; a tenant id is the owner only when `g:owner` names it. If `g:owner` can't be read,
   * a tenant is treated as a customer: its row is then just labelled as a customer's (its own hash),
   * which never shows anyone else's data.
   */
  private async requester(scope: RequesterScope): Promise<Requester> {
    let ownerId: string | null = null;
    try {
      ownerId = await this.tenants.ownerTenantId();
    } catch (err) {
      console.error("[connreq] owner tenant unreadable:", err instanceof Error ? err.message : err);
    }
    if (scope.id === null) {
      if (isCustomerTenantPrefix(scope.prefix)) {
        throw new ConnectorRequestError("unknown requester", "invalid", 400);
      }
      return { fromOwner: true, tenant: ownerId ? sha256(ownerId) : null };
    }
    const fromOwner = scope.id === ownerId || scope.prefix === legacyOwnerPrefix();
    return { fromOwner, tenant: sha256(scope.id) };
  }

  /**
   * Copies the owner's pre-queue rows (`<legacy prefix>:connector_requests`) in once, keeping their
   * ids. A row already in the queue is never overwritten. Another caller holding the lock → skip
   * (the rows show up on a later call).
   */
  private async importLegacy(): Promise<void> {
    const marker = globalKey("connreq", "imported");
    if (await this.kv.get(marker)) return;
    const lockKey = globalKey("connreq", "import-lock");
    const token = randomBytes(12).toString("hex");
    if (!(await this.kv.set(lockKey, token, { nx: true, exSeconds: IMPORT_LOCK_SECONDS }))) return;
    try {
      const legacy = await new Collection(this.kv, legacyOwnerPrefix(), LEGACY_COLLECTION, ConnectorRequestSchema).all();
      if (legacy.length > 0) {
        const ownerId = await this.tenants.ownerTenantId();
        const tenant = ownerId ? sha256(ownerId) : null;
        for (const row of legacy) {
          if (await this.col.get(row.id)) continue;
          await this.col.put({ ...row, tenant, fromOwner: true });
        }
      }
      await this.kv.set(marker, this.clock().toISOString());
    } finally {
      // Check-then-delete, not atomic: at worst another caller's lock goes early, and the import is
      // idempotent (queued rows are never overwritten), so that is harmless.
      if ((await this.kv.get(lockKey)) === token) await this.kv.del(lockKey);
    }
  }

  /**
   * The import only concerns the owner's old rows, so a failure (KV or `g:owner` unreadable) must not
   * break the queue for every tenant: log it and carry on. The marker isn't set, so a later call retries.
   */
  private async tryImportLegacy(): Promise<void> {
    try {
      await this.importLegacy();
    } catch (err) {
      console.error("[connreq] legacy import failed, will retry:", err instanceof Error ? err.message : err);
    }
  }

  private async rows(): Promise<QueuedConnectorRequest[]> {
    await this.tryImportLegacy();
    return this.col.all();
  }

  /** Input must already be validated with `CreateConnectorRequestSchema`. */
  async add(
    input: CreateConnectorRequest,
    source: ConnectorRequestSource,
    scope: RequesterScope,
  ): Promise<{ request: QueuedConnectorRequest; created: boolean }> {
    const key = serviceKey(input.service);
    if (!key) throw new ConnectorRequestError("service name is empty", "invalid", 400);
    const who = await this.requester(scope);
    const now = this.clock().toISOString();
    const open = (await this.rows()).filter(isOpen);
    const mine = open.filter((r) => sameRequester(who, r));
    const existing = mine.find((r) => r.serviceKey === key);
    if (existing) {
      const request = await this.col.put({ ...existing, requestCount: existing.requestCount + 1, updatedAt: now });
      return { request, created: false };
    }
    if (who.fromOwner && mine.length >= MAX_OPEN_CONNECTOR_REQUESTS) {
      throw new ConnectorRequestError(
        `There are already ${mine.length} open connector requests. Decline or finish some first.`,
        "too_many_open",
        429,
      );
    }
    if (!who.fromOwner && mine.length >= MAX_OPEN_CUSTOMER_CONNECTOR_REQUESTS) {
      throw new ConnectorRequestError(
        `You already have ${mine.length} open connector requests. More can be added once some of them are reviewed.`,
        "too_many_open",
        429,
      );
    }
    // Whole-queue cap. The message names no count, so a customer learns nothing about other tenants.
    if (open.length >= MAX_OPEN_QUEUED_CONNECTOR_REQUESTS) {
      throw new ConnectorRequestError("Connector requests can't be taken right now. Try again later.", "queue_full", 429);
    }
    const request = await this.col.put({
      id: newId("creq"),
      service: input.service,
      serviceKey: key,
      purpose: input.purpose,
      category: input.category,
      status: "new",
      source: source.kind === "voice" ? { kind: "voice", device: source.device } : { kind: "owner" },
      requestCount: 1,
      createdAt: now,
      updatedAt: now,
      tenant: who.tenant,
      fromOwner: who.fromOwner,
    });
    return { request, created: true };
  }

  /** Owner only: one row by id. */
  async get(id: string): Promise<QueuedConnectorRequest | null> {
    await this.tryImportLegacy();
    return this.col.get(id);
  }

  /** Owner only: every tenant's rows, newest first. `status` filters to one status. */
  async list(opts: { status?: ConnectorRequestStatus } = {}): Promise<QueuedConnectorRequest[]> {
    return (await this.rows())
      .filter((r) => !opts.status || r.status === opts.status)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  }

  /** One tenant's own rows, newest first, in the customer view (no note, PR link, hash or source). */
  async listForTenant(scope: RequesterScope): Promise<CustomerConnectorRequest[]> {
    const who = await this.requester(scope);
    return (await this.list()).filter((r) => sameRequester(who, r)).map(customerView);
  }

  /** Owner bookkeeping. `null` clears `prUrl` / `note`. In review and live need a PR link. */
  async update(id: string, patch: UpdateConnectorRequest): Promise<QueuedConnectorRequest> {
    await this.tryImportLegacy();
    const current = await this.col.get(id);
    if (!current) throw new ConnectorRequestError("no such connector request", "not_found", 404);
    const next: QueuedConnectorRequest = { ...current, updatedAt: this.clock().toISOString() };
    if (patch.status !== undefined && patch.status !== current.status) {
      if (!CONNECTOR_REQUEST_TRANSITIONS[current.status].includes(patch.status)) {
        throw new ConnectorRequestError(`can't change a request from "${current.status}" to "${patch.status}"`, "bad_transition", 409);
      }
      next.status = patch.status;
    }
    if (patch.prUrl === null) delete next.prUrl;
    else if (patch.prUrl !== undefined) next.prUrl = patch.prUrl;
    if (patch.note === null || patch.note === "") delete next.note;
    else if (patch.note !== undefined) next.note = patch.note;
    if (NEEDS_PR.includes(next.status) && !next.prUrl) {
      throw new ConnectorRequestError(`status "${next.status}" needs a prUrl`, "needs_pr_url", 400);
    }
    // Re-opening a closed request must not create a duplicate open one for the same requester and service.
    if (!isOpen(current) && isOpen(next)) {
      const clash = (await this.col.all()).find(
        (r) => r.id !== id && isOpen(r) && r.serviceKey === current.serviceKey && sameRequester(current, r),
      );
      if (clash) throw new ConnectorRequestError(`request ${clash.id} is already open for this service`, "already_open", 409);
    }
    return this.col.put(next);
  }
}
