import { assertReadbackFits, buildReadback } from "../connectors/readback";
import type { KV } from "../kv";
import { DraftSchema, type Draft } from "../models";
import { newId } from "../util";
import { Collection } from "./collection";

/**
 * What a caller supplies to create a draft. `readback` is deliberately absent: the repo builds it
 * from the structured fields (docs/CONNECTORS.md §5), so no caller (and no model) can write it.
 */
export type NewDraft = Omit<Draft, "id" | "status" | "createdAt" | "cc" | "kind" | "connectorId" | "readback" | "sentAt" | "providerMessageId" | "videoRoom"> & {
  cc?: string[];
  kind?: Draft["kind"];
  connectorId?: string;
};

export class DraftsRepo {
  private readonly col: Collection<Draft>;
  constructor(
    private readonly kv: KV,
    private readonly prefix: string,
    private readonly clock: () => Date,
    /** The tenant's IANA zone (lib/profile.ts `resolve()`); never the owner's env zone for another tenant. */
    private readonly timeZone: () => Promise<string>,
  ) {
    this.col = new Collection(kv, prefix, "drafts", DraftSchema);
  }

  /**
   * `opts.timeZone`: the tenant's zone for the read-back's times (calendar invites; lib/profile.ts).
   * Without it the repo's own tenant zone is read (the profile, so the owner still gets OWNER_TIMEZONE by default).
   */
  async create(input: NewDraft, opts: { timeZone?: string } = {}): Promise<Draft> {
    const kind = input.kind ?? "email";
    const cc = input.cc ?? [];
    const { readback: _ignored, ...fields } = input as NewDraft & { readback?: unknown };
    // The zone only shows in a read-back with times (calendar kinds); skip the profile read otherwise.
    const timeZone = opts.timeZone ?? (input.when ? await this.timeZone() : "UTC");
    return this.col.put({
      ...fields,
      kind,
      connectorId: input.connectorId ?? "google",
      cc,
      readback: assertReadbackFits(
        buildReadback(
          { kind, to: input.to, cc, subject: input.subject, ...(input.when ? { when: input.when } : {}), ...(input.conference ? { conference: input.conference } : {}), ...(input.location ? { location: input.location } : {}) },
          timeZone,
        ),
      ),
      id: newId("drf"),
      status: "pending",
      createdAt: this.clock().toISOString(),
    });
  }

  get(id: string) {
    return this.col.get(id);
  }

  async listPending(): Promise<Draft[]> {
    return (await this.col.all()).filter((d) => d.status === "pending");
  }

  /**
   * Short-lived lock so a double-tap "Approve" on a watch can't send twice.
   * Returns true if this caller owns the lock.
   */
  async acquireSendLock(id: string, ttlSeconds = 60): Promise<boolean> {
    return this.kv.set(`${this.prefix}:lock:draft-send:${id}`, "1", { nx: true, exSeconds: ttlSeconds });
  }

  async releaseSendLock(id: string): Promise<void> {
    await this.kv.del(`${this.prefix}:lock:draft-send:${id}`);
  }

  async markSent(id: string, providerMessageId: string | undefined): Promise<Draft | null> {
    const cur = await this.col.get(id);
    if (!cur) return null;
    return this.col.put({
      ...cur,
      status: "sent",
      sentAt: this.clock().toISOString(),
      ...(providerMessageId ? { providerMessageId } : {}),
    });
  }

  /**
   * Saves the Zoom room an approve attempt just made, before the event is written, so a retried
   * approve reuses it (no second room). Only on a pending Zoom invite with no room yet; returns
   * false (nothing written) otherwise. Callers hold the send lock.
   */
  async setVideoRoom(id: string, room: NonNullable<Draft["videoRoom"]>): Promise<boolean> {
    const cur = await this.col.get(id);
    if (!cur || cur.status !== "pending" || cur.kind !== "calendar_invite" || cur.conference !== "zoom" || cur.videoRoom) return false;
    await this.col.put({ ...cur, videoRoom: room });
    return true;
  }

  /** Never overwrites a sent draft (a lazy-expiry discard may race an approve that just sent). */
  async markDiscarded(id: string): Promise<Draft | null> {
    const cur = await this.col.get(id);
    if (!cur) return null;
    if (cur.status === "sent") return cur;
    return this.col.put({ ...cur, status: "discarded" });
  }
}
