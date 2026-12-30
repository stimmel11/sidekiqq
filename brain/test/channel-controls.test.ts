import { beforeEach, describe, expect, it, vi } from "vitest";
import { setDeps } from "@/lib/deps";
import { POST as ingest } from "@/app/api/messages/ingest/route";
import { GET as listChannels } from "@/app/api/channels/route";
import { POST as setStatus } from "@/app/api/channels/[id]/status/route";
import { GET as listThreads } from "@/app/api/channels/[id]/threads/route";
import { POST as mute } from "@/app/api/channels/[id]/threads/[threadId]/mute/route";
import { ChannelSummarySchema, ThreadSummarySchema, setChannelOnOff, setThreadMuted } from "@/lib/channels/manage";
import { ChannelsRepo } from "@/lib/repos/channels";
import { customerTenantDeps } from "@/lib/tenancy";
import type { DeviceRecord } from "@/lib/models";
import { makeDeps, NO_PARAMS, pairDevice, params, req, type TestDeps } from "./fakes";

/**
 * Channels: owner on/off and thread mute (backlog "channel-agnostic message model", remaining
 * piece 1; docs/CHANNELS.md §7). Owner secret only, owner tenant only, under the ingest lock.
 * Nothing here sends anything or deletes stored messages.
 */

const NOW = new Date("2026-10-16T15:00:00Z");
const SMS = "com.google.android.apps.messaging";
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

const body = (messages: unknown[]) => ({ channel: { appPackage: SMS, label: "Pixel — Messages" }, messages });

async function upload(token: string, messages: unknown[]) {
  const res = await ingest(req("POST", "/api/messages/ingest", { token, body: body(messages) }), NO_PARAMS);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function call(res: Promise<Response>) {
  const r = await res;
  return { status: r.status, body: (await r.json()) as Record<string, any> };
}

const doList = (headers: Record<string, string> = SECRET) => call(listChannels(req("GET", "/api/channels", { headers }), NO_PARAMS));
const doThreads = (id: string, headers: Record<string, string> = SECRET) =>
  call(listThreads(req("GET", `/api/channels/${id}/threads`, { headers }), params({ id })));
const doStatus = (id: string, b: unknown, headers: Record<string, string> = SECRET) =>
  call(setStatus(req("POST", `/api/channels/${id}/status`, { headers, body: b }), params({ id })));
const doMute = (id: string, threadId: string, b: unknown, headers: Record<string, string> = SECRET) =>
  call(mute(req("POST", `/api/channels/${id}/threads/${threadId}/mute`, { headers, body: b }), params({ id, threadId })));

let deps: TestDeps;
let phone: { token: string; device: DeviceRecord };

beforeEach(async () => {
  deps = makeDeps({ now: NOW });
  setDeps(deps);
  phone = (await pairDevice(deps, "phone")) as { token: string; device: DeviceRecord };
});

/** Uploads one message and returns the channel and thread ids it created. */
async function seed(threadKey = "conv-1") {
  expect((await upload(phone.token, [message({ threadKey, externalId: `seed-${threadKey}` })])).status).toBe(200);
  const [channel] = await deps.repos.channels.listChannels();
  const thread = (await deps.repos.channels.listThreads()).find((t) => t.title === "Dana Ruiz" && t.channelId === channel!.id && t.messageCount >= 1);
  return { channelId: channel!.id, threadId: thread!.id };
}

describe("who may use the channel controls", () => {
  it("owner secret only: no credential, a device token, a wrong secret and a session cookie are refused", async () => {
    const { channelId, threadId } = await seed();
    const bad: Record<string, string>[] = [
      {},
      { authorization: `Bearer ${phone.token}` },
      { "x-owner-secret": "nope" },
      { cookie: "__Host-skq_session=v2.abc.def" },
    ];
    for (const headers of bad) {
      expect((await doList(headers)).status).toBe(401);
      expect((await doThreads(channelId, headers)).status).toBe(401);
      expect((await doStatus(channelId, { status: "paused" }, headers)).status).toBe(401);
      expect((await doMute(channelId, threadId, { muted: true }, headers)).status).toBe(401);
    }
    expect((await deps.repos.channels.getChannel(channelId))!.status).toBe("active");
    expect((await deps.repos.channels.getThread(threadId))!.muted).toBe(false);
  });
});

describe("GET /api/channels and /api/channels/:id/threads", () => {
  it("lists channels and threads without participants, keys or message text", async () => {
    const { channelId, threadId } = await seed();
    const list = await doList();
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(1);
    const ch = ChannelSummarySchema.strict().parse(list.body.items[0]);
    expect(ch).toMatchObject({ id: channelId, kind: "sms", status: "active", replyVia: "notification_action", deviceId: phone.device.id });

    const threads = await doThreads(channelId);
    expect(threads.status).toBe(200);
    const t = ThreadSummarySchema.strict().parse(threads.body.items[0]);
    expect(t).toMatchObject({ id: threadId, channelId, title: "Dana Ruiz", muted: false, messageCount: 1 });
    const raw = JSON.stringify(threads.body);
    expect(raw).not.toContain("555");
    expect(raw).not.toContain("revised quote");
    expect(raw).not.toContain("conv-1");
  });

  it("an empty tenant lists nothing; unknown or malformed channel ids are 404", async () => {
    expect((await doList()).body).toEqual({ items: [] });
    expect((await doThreads("chn_" + "0".repeat(24))).status).toBe(404);
    expect((await doThreads("../thr")).status).toBe(404);
  });

  it("threads come most recent first and only for that channel", async () => {
    const { channelId } = await seed("conv-1");
    await upload(phone.token, [message({ threadKey: "conv-2", threadTitle: "Lee", externalId: "x2", at: "2026-10-16T14:59:00Z" })]);
    // Another app's channel on the same phone.
    await ingest(
      req("POST", "/api/messages/ingest", { token: phone.token, body: { channel: { appPackage: "com.facebook.orca" }, messages: [message({ threadKey: "fb", threadTitle: "FB", externalId: "fb" })] } }),
      NO_PARAMS,
    );
    const titles = (await doThreads(channelId)).body.items.map((t: { title: string }) => t.title);
    expect(titles).toEqual(["Lee", "Dana Ruiz"]);
  });
});

describe("POST /api/channels/:id/status", () => {
  it("pausing stops uploads with 409 channel_off and keeps what was stored; resuming lets them in again", async () => {
    const { channelId, threadId } = await seed();
    const r = await doStatus(channelId, { status: "paused" });
    expect(r.status).toBe(200);
    expect(r.body.channel).toMatchObject({ id: channelId, status: "paused" });

    const blocked = await upload(phone.token, [message({ externalId: "after-pause" })]);
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe("channel_off");
    expect((await deps.repos.channels.messages(threadId)).map((m) => m.dedupeKey)).toHaveLength(1);

    expect((await doStatus(channelId, { status: "active" })).body.channel.status).toBe("active");
    expect((await upload(phone.token, [message({ externalId: "after-resume" })])).body).toMatchObject({ accepted: 1 });
  });

  it("the same status again is a no-op that keeps updatedAt", async () => {
    const { channelId } = await seed();
    const before = (await deps.repos.channels.getChannel(channelId))!;
    deps.setNow(new Date("2026-10-16T16:00:00Z"));
    const r = await doStatus(channelId, { status: "active" });
    expect(r.status).toBe(200);
    expect(r.body.channel.updatedAt).toBe(before.updatedAt);
  });

  it("refuses removed/needs_reauth channels, other statuses and extra fields", async () => {
    const { channelId } = await seed();
    for (const status of ["removed", "needs_reauth", "off", 1]) expect((await doStatus(channelId, { status })).status).toBe(400);
    expect((await doStatus(channelId, { status: "paused", deviceId: "x" })).status).toBe(400);
    expect((await doStatus(channelId, {})).status).toBe(400);

    await deps.repos.channels.setChannelStatus(channelId, "removed");
    const r = await doStatus(channelId, { status: "active" });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("channel_locked");
    expect((await deps.repos.channels.getChannel(channelId))!.status).toBe("removed");

    await deps.repos.channels.setChannelStatus(channelId, "needs_reauth");
    expect((await doStatus(channelId, { status: "paused" })).body.code).toBe("channel_locked");
  });

  it("unknown or malformed channel ids are 404", async () => {
    expect((await doStatus("chn_" + "a".repeat(24), { status: "paused" })).status).toBe(404);
    expect((await doStatus("nope", { status: "paused" })).status).toBe(404);
  });
});

describe("POST /api/channels/:id/threads/:threadId/mute", () => {
  it("muting keeps stored messages, drops new ones and names the thread in mutedThreads; unmuting resumes", async () => {
    const { channelId, threadId } = await seed();
    const r = await doMute(channelId, threadId, { muted: true });
    expect(r.status).toBe(200);
    expect(r.body.thread).toMatchObject({ id: threadId, muted: true, messageCount: 1 });

    const up = await upload(phone.token, [message({ externalId: "while-muted" }), message({ threadKey: "conv-2", threadTitle: "Lee", externalId: "other" })]);
    expect(up.body).toEqual({ accepted: 1, duplicates: 0, mutedThreads: ["conv-1"] });
    expect(await deps.repos.channels.messages(threadId)).toHaveLength(1);

    expect((await doMute(channelId, threadId, { muted: false })).body.thread.muted).toBe(false);
    expect((await upload(phone.token, [message({ externalId: "after-unmute" })])).body).toMatchObject({ accepted: 1, mutedThreads: [] });
    expect(await deps.repos.channels.messages(threadId)).toHaveLength(2);
  });

  it("a thread of another channel, an unknown thread and a bad body are refused", async () => {
    const { channelId, threadId } = await seed();
    await ingest(
      req("POST", "/api/messages/ingest", { token: phone.token, body: { channel: { appPackage: "com.facebook.orca" }, messages: [message({ externalId: "fb" })] } }),
      NO_PARAMS,
    );
    const other = (await deps.repos.channels.listChannels()).find((c) => c.id !== channelId)!;
    expect((await doMute(other.id, threadId, { muted: true })).status).toBe(404);
    expect((await doMute(channelId, "thr_missing", { muted: true })).status).toBe(404);
    expect((await doMute(channelId, "../x", { muted: true })).status).toBe(404);
    expect((await doMute(channelId, threadId, { muted: "yes" })).status).toBe(400);
    expect((await doMute(channelId, threadId, { muted: true, title: "x" })).status).toBe(400);
    expect((await deps.repos.channels.getThread(threadId))!.muted).toBe(false);
  });
});

describe("ingest lock", () => {
  it("both controls answer 429 busy while an upload holds the lock and change nothing", async () => {
    const { channelId, threadId } = await seed();
    const lock = await deps.repos.channels.lockIngest();
    expect(lock).not.toBeNull();
    const s = await doStatus(channelId, { status: "paused" });
    expect(s.status).toBe(429);
    expect(s.body.code).toBe("busy");
    const m = await doMute(channelId, threadId, { muted: true });
    expect(m.status).toBe(429);
    expect(m.body.code).toBe("busy");
    // Even a request for the status it already has waits for the lock.
    expect((await doStatus(channelId, { status: "active" })).status).toBe(429);
    expect((await deps.repos.channels.getChannel(channelId))!.status).toBe("active");
    expect((await deps.repos.channels.getThread(threadId))!.muted).toBe(false);
    // The controls never free a lock they didn't take.
    expect(await deps.repos.channels.lockIngest()).toBeNull();
    await deps.repos.channels.unlockIngest(lock!);
    expect((await doStatus(channelId, { status: "paused" })).status).toBe(200);
  });

  it("frees the lock after a change and after a failed write", async () => {
    const { channelId, threadId } = await seed();
    await setThreadMuted(deps.repos.channels, channelId, threadId, true);
    const spy = vi.spyOn(deps.repos.channels, "setChannelStatus").mockRejectedValueOnce(new Error("kv down"));
    await expect(setChannelOnOff(deps.repos.channels, channelId, "paused")).rejects.toThrow("kv down");
    spy.mockRestore();
    const spy2 = vi.spyOn(deps.repos.channels, "setMuted").mockRejectedValueOnce(new Error("kv down"));
    await expect(setThreadMuted(deps.repos.channels, channelId, threadId, false)).rejects.toThrow("kv down");
    spy2.mockRestore();
    const lock = await deps.repos.channels.lockIngest();
    expect(lock).not.toBeNull();
    await deps.repos.channels.unlockIngest(lock!);
  });
});

describe("tenancy", () => {
  it("the owner's routes never list or change a customer's channels", async () => {
    const record = await deps.tenants.createCustomerTenant();
    const cdeps = customerTenantDeps(deps, record);
    const { token } = await cdeps.repos.devices.create("phone");
    expect((await upload(token, [message({ externalId: "cust" })])).status).toBe(200);
    const [custChannel] = await cdeps.repos.channels.listChannels();
    const [custThread] = await cdeps.repos.channels.listThreads();

    expect((await doList()).body.items).toEqual([]);
    expect((await doThreads(custChannel!.id)).status).toBe(404);
    expect((await doStatus(custChannel!.id, { status: "paused" })).status).toBe(404);
    expect((await doMute(custChannel!.id, custThread!.id, { muted: true })).status).toBe(404);
    expect((await cdeps.repos.channels.getChannel(custChannel!.id))!.status).toBe("active");
    expect((await cdeps.repos.channels.getThread(custThread!.id))!.muted).toBe(false);
  });

  it("enforceTenantCap keeps a mute set after its read of the thread list", async () => {
    const { threadId } = await seed();
    await upload(phone.token, [message({ externalId: "second" })]);
    const small = new ChannelsRepo(deps.kv, "t", deps.clock, { tenantCap: 1 });
    const threads = (small as unknown as { threads: { all: () => Promise<unknown[]> } }).threads;
    const original = threads.all.bind(threads);
    vi.spyOn(threads, "all").mockImplementationOnce(async () => {
      const stale = await original();
      await deps.repos.channels.setMuted(threadId, true); // the owner's mute lands now
      return stale;
    });
    expect(await small.enforceTenantCap()).toBe(1);
    const t = (await deps.repos.channels.getThread(threadId))!;
    expect(t.muted).toBe(true);
    expect(t.messageCount).toBe(1);
  });
});
