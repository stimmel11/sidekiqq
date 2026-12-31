import { beforeEach, describe, expect, it, vi } from "vitest";
import { setDeps } from "@/lib/deps";
import { POST as ingest } from "@/app/api/messages/ingest/route";
import { POST as setStatus } from "@/app/api/channels/[id]/status/route";
import { GET as listThreads } from "@/app/api/channels/[id]/threads/route";
import { POST as mute } from "@/app/api/channels/[id]/threads/[threadId]/mute/route";
import { POST as purge } from "@/app/api/channels/[id]/delete-messages/route";
import { ChannelSummarySchema, deleteChannelMessages } from "@/lib/channels/manage";
import { ChannelsRepo } from "@/lib/repos/channels";
import { customerTenantDeps } from "@/lib/tenancy";
import type { DeviceRecord } from "@/lib/models";
import { makeDeps, NO_PARAMS, pairDevice, params, req, type TestDeps } from "./fakes";

/**
 * "Delete what was collected" for a paused channel (docs/CHANNELS.md §7; backlog "channel-agnostic
 * message model", remaining piece). Owner secret only, owner tenant only, paused channels only,
 * under the ingest lock. Nothing here sends anything.
 */

const NOW = new Date("2026-10-16T15:00:00Z");
const SMS = "com.google.android.apps.messaging";
const FB = "com.facebook.orca";
const SECRET = { "x-owner-secret": process.env.OWNER_SECRET! };

function message(over: Record<string, unknown> = {}) {
  return {
    threadKey: "conv-1",
    threadTitle: "Dana Ruiz",
    from: { handle: "+1 (303) 555-0100", handleKind: "phone", name: "Dana Ruiz" },
    at: "2026-10-16T14:58:00Z",
    text: "Can you send the revised quote by Friday?",
    textComplete: true,
    ...over,
  };
}

async function upload(token: string, messages: unknown[], appPackage = SMS) {
  const res = await ingest(req("POST", "/api/messages/ingest", { token, body: { channel: { appPackage }, messages } }), NO_PARAMS);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function call(res: Promise<Response>) {
  const r = await res;
  return { status: r.status, body: (await r.json()) as Record<string, any> };
}

const doPurge = (id: string, b: unknown = { confirm: true }, headers: Record<string, string> = SECRET) =>
  call(purge(req("POST", `/api/channels/${id}/delete-messages`, { headers, body: b }), params({ id })));
const doStatus = (id: string, status: string) =>
  call(setStatus(req("POST", `/api/channels/${id}/status`, { headers: SECRET, body: { status } }), params({ id })));
const doMute = (id: string, threadId: string, muted: boolean) =>
  call(mute(req("POST", `/api/channels/${id}/threads/${threadId}/mute`, { headers: SECRET, body: { muted } }), params({ id, threadId })));
const doThreads = (id: string) => call(listThreads(req("GET", `/api/channels/${id}/threads`, { headers: SECRET }), params({ id })));

let deps: TestDeps;
let phone: { token: string; device: DeviceRecord };

beforeEach(async () => {
  deps = makeDeps({ now: NOW });
  setDeps(deps);
  phone = (await pairDevice(deps, "phone")) as { token: string; device: DeviceRecord };
});

const repo = () => deps.repos.channels;

/** Two SMS threads (2 + 1 messages) and one Messenger thread; returns ids. */
async function seed() {
  expect(
    (await upload(phone.token, [message({ externalId: "a1" }), message({ externalId: "a2", text: "Also the deposit" }), message({ threadKey: "conv-2", threadTitle: "Lee", externalId: "b1" })])).status,
  ).toBe(200);
  expect((await upload(phone.token, [message({ threadKey: "fb-1", threadTitle: "FB friend", externalId: "f1", text: "See you Sunday", from: { handle: "fbuser", handleKind: "name", name: "FB friend" } })], FB)).status).toBe(200);
  const channels = await repo().listChannels();
  const sms = channels.find((c) => c.kind === "sms")!;
  const fb = channels.find((c) => c.kind === "messenger")!;
  const threads = await repo().listThreads();
  const dana = threads.find((t) => t.title === "Dana Ruiz")!;
  const lee = threads.find((t) => t.title === "Lee")!;
  const fbThread = threads.find((t) => t.channelId === fb.id)!;
  return { sms: sms.id, fb: fb.id, dana, lee, fbThread };
}

/** Every key and value the fake KV holds, for "nothing left behind" checks. */
async function dump(): Promise<string> {
  const out: string[] = [];
  for (const k of deps.kv.keys()) out.push(k, (await deps.kv.get(k)) ?? JSON.stringify(await deps.kv.hgetall(k)));
  return out.join("\n");
}

describe("who may delete", () => {
  it("owner secret only: no credential, a device token, a wrong secret and a session cookie are refused", async () => {
    const { sms, dana } = await seed();
    await doStatus(sms, "paused");
    const bad: Record<string, string>[] = [
      {},
      { authorization: `Bearer ${phone.token}` },
      { "x-owner-secret": "nope" },
      { cookie: "__Host-skq_session=v2.abc.def" },
      { authorization: `Bearer ${phone.token}`, cookie: "__Host-skq_session=v2.abc.def" },
    ];
    for (const headers of bad) {
      expect((await doPurge(sms, { confirm: true }, headers)).status).toBe(401);
    }
    expect(await repo().messages(dana.id)).toHaveLength(2);
  });

  it("needs a literal { confirm: true } and nothing else", async () => {
    const { sms, dana } = await seed();
    await doStatus(sms, "paused");
    for (const b of [{}, { confirm: false }, { confirm: "true" }, { confirm: 1 }, { confirm: true, threadId: dana.id }]) {
      expect((await doPurge(sms, b)).status).toBe(400);
    }
    expect(await repo().messages(dana.id)).toHaveLength(2);
  });

  it("unknown or malformed channel ids are 404", async () => {
    expect((await doPurge("chn_" + "0".repeat(24))).status).toBe(404);
    expect((await doPurge("../chan")).status).toBe(404);
  });
});

describe("POST /api/channels/:id/delete-messages", () => {
  it("refuses an active channel with 409 channel_active and deletes nothing", async () => {
    const { sms, dana, lee } = await seed();
    const r = await doPurge(sms);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("channel_active");
    expect(await repo().messages(dana.id)).toHaveLength(2);
    expect(await repo().getThread(lee.id)).not.toBeNull();
  });

  it("deletes a paused channel's messages and threads, keeps the channel paused and leaves other channels alone", async () => {
    const { sms, fb, dana, lee, fbThread } = await seed();
    await doStatus(sms, "paused");
    const r = await doPurge(sms);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ deletedMessages: 3, deletedThreads: 2, keptMutedThreads: 0 });
    expect(ChannelSummarySchema.strict().parse(r.body.channel)).toMatchObject({ id: sms, status: "paused" });

    expect(await repo().getThread(dana.id)).toBeNull();
    expect(await repo().getThread(lee.id)).toBeNull();
    expect(await repo().messages(dana.id)).toEqual([]);
    expect(await repo().threadByKey(dana.key)).toBeNull();
    expect(await deps.kv.get(`${(repo() as unknown as { prefix: string }).prefix}:thrkey:${dana.key}`)).toBeNull();
    expect((await doThreads(sms)).body.items).toEqual([]);

    // The other app's channel is untouched.
    expect((await repo().getChannel(fb))!.status).toBe("active");
    expect(await repo().messages(fbThread.id)).toHaveLength(1);

    // No message text or sender number is left anywhere for the purged channel.
    const raw = await dump();
    expect(raw).toContain("See you Sunday"); // the helper does see stored text
    expect(raw).not.toContain("revised quote");
    expect(raw).not.toContain("deposit");
    expect(raw).not.toContain("555");
    expect(raw).not.toContain("Dana Ruiz");
  });

  it("a muted thread keeps a bare record so the mute holds after the channel is turned back on", async () => {
    const { sms, dana, lee } = await seed();
    expect((await doMute(sms, dana.id, true)).status).toBe(200);
    await doStatus(sms, "paused");
    const r = await doPurge(sms);
    expect(r.body).toMatchObject({ deletedMessages: 3, deletedThreads: 1, keptMutedThreads: 1 });

    const kept = (await repo().getThread(dana.id))!;
    expect(kept).toMatchObject({ muted: true, messageCount: 0, participants: [], title: ChannelsRepo.PURGED_MUTED_TITLE });
    const raw = await dump();
    expect(raw).not.toContain("Dana Ruiz");
    expect(raw).not.toContain("555");
    expect(raw).not.toContain("revised quote");
    // A repeat deletes nothing more and reports the kept muted thread again.
    expect((await doPurge(sms)).body).toMatchObject({ deletedMessages: 0, deletedThreads: 0, keptMutedThreads: 1 });
    expect(await repo().messages(dana.id)).toEqual([]);
    expect(await repo().getThread(lee.id)).toBeNull();

    await doStatus(sms, "active");
    const up = await upload(phone.token, [message({ externalId: "after-1" }), message({ threadKey: "conv-2", threadTitle: "Lee", externalId: "after-2" })]);
    expect(up.body).toEqual({ accepted: 1, duplicates: 0, mutedThreads: ["conv-1"] });
    expect(await repo().messages(dana.id)).toEqual([]);
    // Lee's thread comes back as a new thread holding only the new message.
    const lee2 = (await repo().listThreads()).find((t) => t.title === "Lee")!;
    expect(lee2.id).not.toBe(lee.id);
    expect(await repo().messages(lee2.id)).toHaveLength(1);
  });

  it("works for removed and needs_reauth channels and is idempotent", async () => {
    const { sms } = await seed();
    await repo().setChannelStatus(sms, "removed");
    expect((await doPurge(sms)).body).toMatchObject({ deletedMessages: 3, deletedThreads: 2 });
    const again = await doPurge(sms);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ deletedMessages: 0, deletedThreads: 0, keptMutedThreads: 0, channel: { status: "removed" } });
    await repo().setChannelStatus(sms, "needs_reauth");
    expect((await doPurge(sms)).status).toBe(200);
  });

  it("a channel switched back on midway stops the purge with 409; a re-run after pausing finishes it", async () => {
    const { sms, dana, lee } = await seed();
    await doStatus(sms, "paused");
    const original = repo().purgeThread.bind(repo());
    const spy = vi.spyOn(repo(), "purgeThread").mockImplementationOnce(async (t) => {
      const out = await original(t);
      await repo().setChannelStatus(sms, "active"); // e.g. the lock expired and the owner resumed
      return out;
    });
    await expect(deleteChannelMessages(repo(), sms)).rejects.toMatchObject({ status: 409, code: "channel_active" });
    spy.mockRestore();
    const left = [await repo().getThread(dana.id), await repo().getThread(lee.id)].filter(Boolean);
    expect(left).toHaveLength(1);

    await doStatus(sms, "paused");
    expect((await doPurge(sms)).body).toMatchObject({ deletedThreads: 1 });
    expect((await repo().listThreads()).filter((t) => t.channelId === sms)).toEqual([]);
  });

  it("a purge that died halfway leaves no orphan record; resuming the channel starts that thread empty", async () => {
    const { sms, dana } = await seed();
    await doStatus(sms, "paused");
    const kv = deps.kv;
    const realDel = kv.del.bind(kv);
    vi.spyOn(kv, "del").mockImplementation(async (key: string) => {
      if (key.includes(":thrkey:")) throw new Error("kv down"); // dies after the record is gone
      return realDel(key);
    });
    expect((await doPurge(sms)).status).toBe(500);
    vi.restoreAllMocks();
    expect(await repo().getThread(dana.id)).toBeNull();
    expect(await repo().messages(dana.id)).toEqual([]);

    // The owner turns it back on instead of re-running: no stale record, count or participants.
    await doStatus(sms, "active");
    expect((await upload(phone.token, [message({ externalId: "fresh" })])).body).toMatchObject({ accepted: 1 });
    const threads = (await repo().listThreads()).filter((t) => t.channelId === sms && t.title === "Dana Ruiz");
    expect(threads).toHaveLength(1); // no orphan copy beside the new one
    const fresh = threads[0]!;
    expect(fresh.messageCount).toBe(1);
    expect((await repo().messages(fresh.id)).map((m) => m.text)).toEqual(["Can you send the revised quote by Friday?"]);
  });

  it("stops with 429 busy if its lock expired midway, and a re-run finishes", async () => {
    const { sms } = await seed();
    await doStatus(sms, "paused");
    const original = repo().purgeThread.bind(repo());
    const spy = vi.spyOn(repo(), "purgeThread").mockImplementationOnce(async (t) => {
      const out = await original(t);
      const prefix = (repo() as unknown as { prefix: string }).prefix;
      await deps.kv.set(`${prefix}:lock:msg-ingest`, "someone-else"); // our lock expired and another call took it
      return out;
    });
    await expect(deleteChannelMessages(repo(), sms)).rejects.toMatchObject({ status: 429, code: "busy" });
    spy.mockRestore();
    const prefix = (repo() as unknown as { prefix: string }).prefix;
    expect(await deps.kv.get(`${prefix}:lock:msg-ingest`)).toBe("someone-else"); // not freed by us
    await deps.kv.del(`${prefix}:lock:msg-ingest`);
    expect((await doPurge(sms)).body).toMatchObject({ deletedThreads: 1 });
    expect((await repo().listThreads()).filter((t) => t.channelId === sms)).toEqual([]);
  });
});

describe("ingest lock", () => {
  it("answers 429 busy while an upload holds the lock, deletes nothing and frees its own lock afterwards", async () => {
    const { sms, dana } = await seed();
    await doStatus(sms, "paused");
    const lock = await repo().lockIngest();
    const r = await doPurge(sms);
    expect(r.status).toBe(429);
    expect(r.body.code).toBe("busy");
    expect(await repo().messages(dana.id)).toHaveLength(2);
    expect(await repo().lockIngest()).toBeNull(); // never freed a lock it didn't take
    await repo().unlockIngest(lock!);
    expect((await doPurge(sms)).status).toBe(200);
    const again = await repo().lockIngest();
    expect(again).not.toBeNull();
    await repo().unlockIngest(again!);
  });
});

describe("tenancy", () => {
  it("the owner's route never deletes a customer's channel", async () => {
    const record = await deps.tenants.createCustomerTenant();
    const cdeps = customerTenantDeps(deps, record);
    const { token } = await cdeps.repos.devices.create("phone");
    expect((await upload(token, [message({ externalId: "cust" })])).status).toBe(200);
    const [custChannel] = await cdeps.repos.channels.listChannels();
    await cdeps.repos.channels.setChannelStatus(custChannel!.id, "paused");
    const [custThread] = await cdeps.repos.channels.listThreads();

    expect((await doPurge(custChannel!.id)).status).toBe(404);
    expect(await cdeps.repos.channels.messages(custThread!.id)).toHaveLength(1);
  });

  it("purgeThread on one tenant's repo never touches another prefix", async () => {
    const { dana } = await seed();
    const other = new ChannelsRepo(deps.kv, "t:other", deps.clock);
    await other.purgeThread(dana);
    expect(await repo().messages(dana.id)).toHaveLength(2);
    expect(await repo().getThread(dana.id)).not.toBeNull();
  });
});
