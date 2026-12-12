import { beforeEach, describe, expect, it } from "vitest";
import { setDeps } from "@/lib/deps";
import { POST as ingest } from "@/app/api/messages/ingest/route";
import { ANDROID_APPS, androidApp } from "@/lib/channels/apps";
import { deviceParticipant, ingestMessages } from "@/lib/channels/ingest";
import { ChannelsRepo } from "@/lib/repos/channels";
import { customerTenantDeps } from "@/lib/tenancy";
import { IngestMessagesResponseSchema, type DeviceRecord, type IngestMessagesRequest } from "@/lib/models";
import { vi } from "vitest";
import { makeDeps, MemoryKV, NO_PARAMS, pairDevice, req, type TestDeps } from "./fakes";

/**
 * Channels build step 1 (docs/CHANNELS.md §2, §5.1): the channel-agnostic message model and
 * `POST /api/messages/ingest`. Phones report what they could read; the brain stores it per tenant.
 * Nothing sends, and the device never chooses the channel kind or reply route.
 */

const NOW = new Date("2026-10-16T15:00:00Z");
const SMS = "com.google.android.apps.messaging";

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

function body(messages: unknown[], channel: Record<string, unknown> = {}) {
  return { channel: { appPackage: SMS, label: "Stimmel's Pixel — Messages", ...channel }, messages };
}

async function post(token: string | undefined, b: unknown, headers?: Record<string, string>) {
  const res = await ingest(req("POST", "/api/messages/ingest", { token, body: b, headers }), NO_PARAMS);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

let deps: TestDeps;
let phone: { token: string; device: DeviceRecord };

beforeEach(async () => {
  deps = makeDeps({ now: NOW });
  setDeps(deps);
  phone = (await pairDevice(deps, "phone")) as { token: string; device: DeviceRecord };
});

describe("POST /api/messages/ingest: auth and validation", () => {
  it("requires a phone's device token", async () => {
    expect((await post(undefined, body([message()]))).status).toBe(401);
    const watch = await pairDevice(deps, "watch");
    const r = await post(watch.token, body([message()]));
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("wrong_device_kind");
    expect(await deps.repos.channels.listChannels()).toEqual([]);
  });

  it("refuses apps outside the server allowlist, including personal WhatsApp until the owner decides", async () => {
    for (const appPackage of ["com.whatsapp", "com.example.evil", "com.twilio.sms"]) {
      const r = await post(phone.token, body([message()], { appPackage }));
      expect(r.status).toBe(400);
      expect(r.body.code).toBe("unknown_app");
    }
    // Not a package name at all.
    expect((await post(phone.token, body([message()], { appPackage: "../../etc" }))).status).toBe(400);
    // Object prototype keys are not allowlisted apps.
    expect((await post(phone.token, body([message()], { appPackage: "constructor.x" }))).status).toBe(400);
    expect(await deps.repos.channels.listChannels()).toEqual([]);
  });

  it("caps a call at 50 messages and 64 KB", async () => {
    expect((await post(phone.token, body([]))).status).toBe(400);
    const many = Array.from({ length: 51 }, (_, i) => message({ externalId: `m${i}` }));
    expect((await post(phone.token, body(many))).status).toBe(400);
    const big = Array.from({ length: 20 }, (_, i) => message({ externalId: `b${i}`, text: "x".repeat(4000) }));
    const r = await post(phone.token, body(big));
    expect(r.status).toBe(413);
    expect(r.body.code).toBe("too_large");
    expect((await post(phone.token, body([message()]), { "content-length": "999999" })).status).toBe(413);
    expect(await deps.repos.channels.listThreads()).toEqual([]);
  });

  it("rejects bad times and handle kinds that only webhooks may use", async () => {
    expect((await post(phone.token, body([message({ at: "yesterday" })]))).status).toBe(400);
    expect((await post(phone.token, body([message({ from: { handle: "123", handleKind: "psid" } })]))).status).toBe(400);
  });
});

describe("POST /api/messages/ingest: storing", () => {
  it("stores channel, thread and message, with kind/source/reply route chosen by the brain", async () => {
    const r = await post(phone.token, body([message({ kind: "voicemail", replyVia: "provider" })], { kind: "messenger_page", source: "provider", replyVia: "meta_api" }));
    expect(r.status).toBe(200);
    expect(IngestMessagesResponseSchema.parse(r.body)).toEqual({ accepted: 1, duplicates: 0, mutedThreads: [] });

    const [channel] = await deps.repos.channels.listChannels();
    expect(channel).toMatchObject({
      kind: "sms",
      source: "android_notification",
      replyVia: "notification_action",
      deviceId: phone.device.id,
      status: "active",
      label: "Stimmel's Pixel — Messages",
    });
    const [thread] = await deps.repos.channels.listThreads();
    expect(thread).toMatchObject({ channelId: channel!.id, title: "Dana Ruiz", isGroup: false, muted: false, messageCount: 1, lastMessageAt: "2026-10-16T14:58:00.000Z" });
    expect(thread!.key).toBe(ChannelsRepo.threadKey(channel!.id, "conv-1"));
    expect(thread!.participants).toEqual([{ handle: "+13035550100", handleKind: "phone", name: "Dana Ruiz", isOwner: false }]);
    const [msg] = await deps.repos.channels.messages(thread!.id);
    expect(msg).toMatchObject({
      threadId: thread!.id,
      channelId: channel!.id,
      direction: "in",
      at: "2026-10-16T14:58:00.000Z",
      text: "Can you send the revised quote by Friday?",
      textComplete: true,
      attachments: [],
      ingestedAt: NOW.toISOString(),
      deviceId: phone.device.id,
    });
    // Nothing reached a sender, push or the command queue.
    expect(deps.sender.sendDraft).not.toHaveBeenCalled();
    expect(await deps.repos.commands.pendingFor(phone.device.id)).toEqual([]);
  });

  it("maps Messenger and Facebook packages; Facebook activity has no reply route", async () => {
    await post(phone.token, body([message()], { appPackage: "com.facebook.orca", label: "Messenger" }));
    await post(phone.token, body([message({ from: { handle: "Acme Group", handleKind: "name" } })], { appPackage: "com.facebook.katana", label: "Facebook" }));
    const byKind = Object.fromEntries((await deps.repos.channels.listChannels()).map((c) => [c.kind, c.replyVia]));
    expect(byKind).toEqual({ messenger: "notification_action", facebook: "none" });
    expect(Object.keys(ANDROID_APPS)).not.toContain("com.whatsapp");
  });

  it("dedupes by external id, or by thread + sender + minute + text when there is none", async () => {
    const a = await post(phone.token, body([message({ externalId: "sms-1" }), message({ text: "Second", at: "2026-10-16T14:59:10Z" })]));
    expect(a.body).toMatchObject({ accepted: 2, duplicates: 0 });
    // A retry of the same batch (the second message re-reported a few seconds later in the same minute).
    const b = await post(phone.token, body([message({ externalId: "sms-1", text: "edited preview" }), message({ text: "Second", at: "2026-10-16T14:59:40Z" })]));
    expect(b.body).toMatchObject({ accepted: 0, duplicates: 2 });
    // Same text a minute later is a new message.
    const c = await post(phone.token, body([message({ text: "Second", at: "2026-10-16T15:00:10Z" })]));
    expect(c.body).toMatchObject({ accepted: 1, duplicates: 0 });
    const [thread] = await deps.repos.channels.listThreads();
    expect((await deps.repos.channels.messages(thread!.id)).map((m) => m.text)).toEqual([
      "Can you send the revised quote by Friday?",
      "Second",
      "Second",
    ]);
    expect(thread!.messageCount).toBe(3);
  });

  it("identifies threads by the source key, never by the title the sender controls", async () => {
    await post(phone.token, body([message({ threadKey: "conv-1", threadTitle: "Dana Ruiz" })]));
    await post(phone.token, body([message({ threadKey: "conv-2", threadTitle: "Dana Ruiz", text: "other" })]));
    await post(phone.token, body([message({ threadKey: "conv-1", threadTitle: "Dana R. (work)", text: "renamed", at: "2026-10-16T14:59:00Z" })]));
    const threads = await deps.repos.channels.listThreads();
    expect(threads).toHaveLength(2);
    const one = threads.find((t) => t.key === ChannelsRepo.threadKey(t.channelId, "conv-1"))!;
    expect(one).toMatchObject({ title: "Dana R. (work)", messageCount: 2, lastMessageAt: "2026-10-16T14:59:00.000Z" });
    // Channel ids are per device: the same key on another phone is another thread.
    const other = (await pairDevice(deps, "phone")) as { token: string };
    await post(other.token, body([message()]));
    expect(await deps.repos.channels.listThreads()).toHaveLength(3);
    expect(await deps.repos.channels.listChannels()).toHaveLength(2);
  });

  it("keeps group flags, owner messages and participants (capped and de-duplicated)", async () => {
    const members = Array.from({ length: 55 }, (_, i) => message({ threadKey: "grp", threadTitle: "Crew", isGroup: true, externalId: `g${i}`, from: { handle: `Member ${i}`, handleKind: "name" } }));
    const r = await post(phone.token, body([...members.slice(0, 48), message({ threadKey: "grp", threadTitle: "Crew", isGroup: true, direction: "out", externalId: "mine", from: { handle: "Stimmel", handleKind: "name" }, text: "I'll bring the deck Friday" })]));
    expect(r.body).toMatchObject({ accepted: 49 });
    await post(phone.token, body(members.slice(48)));
    await post(phone.token, body([message({ threadKey: "grp", threadTitle: "Crew", isGroup: true, externalId: "again", from: { handle: "Member 1", handleKind: "name" } })]));
    const [t] = await deps.repos.channels.listThreads();
    expect(t).toMatchObject({ isGroup: true, title: "Crew", messageCount: 57 });
    expect(t!.participants).toHaveLength(50);
    expect(t!.participants.filter((p) => p.handle === "Member 1")).toHaveLength(1);
    expect(t!.participants.find((p) => p.isOwner)).toEqual({ handle: "Stimmel", handleKind: "name", isOwner: true });
    const mine = (await deps.repos.channels.messages(t!.id)).find((m) => m.direction === "out");
    expect(mine).toMatchObject({ text: "I'll bring the deck Friday", from: { isOwner: true } });
  });

  it("cleans text, cuts it at 4000 characters and marks it incomplete", async () => {
    await post(phone.token, body([message({ text: `a\u0000b\nc${"z".repeat(4100)}`, threadTitle: "Dana‮\u0007 Ruiz  " })]));
    const [t] = await deps.repos.channels.listThreads();
    expect(t!.title).toBe("Dana Ruiz");
    const [m] = await deps.repos.channels.messages(t!.id);
    expect(m!.text.startsWith("ab\nc")).toBe(true);
    expect(m!.text).toHaveLength(4000);
    expect(m!.textComplete).toBe(false);
  });

  it("keeps only phone-number-shaped handles as phone; others become names", () => {
    expect(deviceParticipant({ handle: "+1 303-555-0100", handleKind: "phone" }, false)).toEqual({ handle: "+13035550100", handleKind: "phone", isOwner: false });
    expect(deviceParticipant({ handle: "72975", handleKind: "phone" }, false)).toMatchObject({ handle: "72975", handleKind: "phone" });
    expect(deviceParticipant({ handle: "VZW NOTICE", handleKind: "phone" }, false)).toMatchObject({ handle: "VZW NOTICE", handleKind: "name" });
    expect(deviceParticipant({ handle: "call +1 303 555 0100 now", handleKind: "phone" }, false)).toMatchObject({ handleKind: "name" });
  });

  it("treats a future time as now and drops messages past the 90-day window", async () => {
    const r = await post(phone.token, body([message({ at: "2026-10-17T15:00:00Z", externalId: "f" }), message({ at: "2026-07-01T00:00:00Z", externalId: "old" })]));
    expect(r.body).toMatchObject({ accepted: 1, duplicates: 0 });
    const [t] = await deps.repos.channels.listThreads();
    expect((await deps.repos.channels.messages(t!.id)).map((m) => m.at)).toEqual([NOW.toISOString()]);
    // A batch that is only old messages creates no thread.
    await post(phone.token, body([message({ threadKey: "ancient", at: "2026-01-01T00:00:00Z" })]));
    expect(await deps.repos.channels.listThreads()).toHaveLength(1);
  });
});

describe("mute, pause and the ingest lock", () => {
  it("stops storing a muted thread and tells the phone its key", async () => {
    await post(phone.token, body([message()]));
    const [t] = await deps.repos.channels.listThreads();
    await deps.repos.channels.setMuted(t!.id, true);
    const r = await post(phone.token, body([message({ text: "new", externalId: "n1" }), message({ threadKey: "conv-9", text: "other" })]));
    expect(r.body).toEqual({ accepted: 1, duplicates: 0, mutedThreads: ["conv-1"] });
    expect(await deps.repos.channels.messages(t!.id)).toHaveLength(1);
    await deps.repos.channels.setMuted(t!.id, false);
    expect((await post(phone.token, body([message({ text: "new", externalId: "n1" })]))).body).toMatchObject({ accepted: 1, mutedThreads: [] });
    expect(await deps.repos.channels.setMuted("thr_missing", true)).toBeNull();
  });

  it("refuses a channel the owner turned off", async () => {
    await post(phone.token, body([message()]));
    const [c] = await deps.repos.channels.listChannels();
    await deps.repos.channels.setChannelStatus(c!.id, "paused");
    const r = await post(phone.token, body([message({ externalId: "x" })]));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("channel_off");
    // A new label from the phone doesn't turn it back on.
    await post(phone.token, body([message({ externalId: "y" })], { label: "Renamed" }));
    expect((await deps.repos.channels.getChannel(c!.id))!.status).toBe("paused");
  });

  it("answers 429 busy while another upload holds the tenant lock, and frees the lock after each call", async () => {
    const held = await deps.repos.channels.lockIngest();
    expect(held).not.toBeNull();
    const r = await post(phone.token, body([message()]));
    expect(r.status).toBe(429);
    expect(r.body.code).toBe("busy");
    await deps.repos.channels.unlockIngest(held!);
    expect((await post(phone.token, body([message()]))).status).toBe(200);
    // Freed after a call that fails inside the lock too (paused channel → 409).
    const [c] = await deps.repos.channels.listChannels();
    await deps.repos.channels.setChannelStatus(c!.id, "paused");
    expect((await post(phone.token, body([message({ externalId: "z" })]))).status).toBe(409);
    const again = await deps.repos.channels.lockIngest();
    expect(again).not.toBeNull();
    // Someone else's token can't free it.
    await deps.repos.channels.unlockIngest("lk_other");
    expect(await deps.repos.channels.lockIngest()).toBeNull();
  });
});

describe("caps", () => {
  const device = { id: "dev_1", kind: "phone" } as DeviceRecord;
  const req1 = (n: number, thread: string, startMinute = 0): IngestMessagesRequest => ({
    channel: { appPackage: SMS, label: "" },
    messages: Array.from({ length: n }, (_, i) => ({
      threadKey: thread,
      threadTitle: thread,
      isGroup: false,
      direction: "in" as const,
      from: { handle: "+13035550100", handleKind: "phone" as const },
      at: new Date(Date.parse("2026-10-16T10:00:00Z") + (startMinute + i) * 60_000).toISOString(),
      text: `${thread} ${startMinute + i}`,
      textComplete: true,
      attachments: [],
    })),
  });

  it("keeps the newest messages per thread and the newest threads per tenant", async () => {
    const repo = new ChannelsRepo(new MemoryKV(() => NOW.getTime()), "c", () => NOW, { threadCap: 5, tenantCap: 8 });
    await ingestMessages(repo, device, req1(7, "a"), NOW);
    let [a] = await repo.listThreads();
    expect(a!.messageCount).toBe(5);
    expect((await repo.messages(a!.id)).map((m) => m.text)).toEqual(["a 2", "a 3", "a 4", "a 5", "a 6"]);
    // A newer thread pushes the tenant over 8: the older thread loses its oldest messages.
    await ingestMessages(repo, device, req1(4, "b", 100), NOW);
    const threads = await repo.listThreads();
    a = threads.find((t) => t.title === "a")!;
    const b = threads.find((t) => t.title === "b")!;
    expect(a.messageCount + b.messageCount).toBe(8);
    expect(b.messageCount).toBe(4);
    expect((await repo.messages(a.id)).map((m) => m.text)).toEqual(["a 3", "a 4", "a 5", "a 6"]);
  });

  it("deletes raw text past the retention window when the thread is next written", async () => {
    let now = NOW;
    const repo = new ChannelsRepo(new MemoryKV(() => now.getTime()), "c", () => now);
    await ingestMessages(repo, device, req1(2, "a"), now);
    now = new Date(NOW.getTime() + 91 * 86_400_000);
    const later = req1(1, "a");
    later.messages[0]!.at = now.toISOString();
    later.messages[0]!.text = "fresh";
    await ingestMessages(repo, device, later, now);
    const [t] = await repo.listThreads();
    expect((await repo.messages(t!.id)).map((m) => m.text)).toEqual(["fresh"]);
    expect(t!.messageCount).toBe(1);
  });
});

describe("tenancy", () => {
  it("a customer's phone writes only under the customer's prefix, and the owner's records never see it", async () => {
    const record = await deps.tenants.createCustomerTenant();
    const cdeps = customerTenantDeps(deps, record);
    const { token } = await cdeps.repos.devices.create("phone");
    const before = new Set(deps.kv.keys());
    const r = await post(token, body([message({ text: "customer secret" })]));
    expect(r.status).toBe(200);
    for (const k of deps.kv.keys()) {
      if (before.has(k)) continue;
      expect(k.startsWith(`${record.prefix}:`) || k.startsWith("sk:g:")).toBe(true);
    }
    expect(await deps.repos.channels.listThreads()).toEqual([]);
    const [t] = await cdeps.repos.channels.listThreads();
    expect((await cdeps.repos.channels.messages(t!.id)).map((m) => m.text)).toEqual(["customer secret"]);
  });
});

describe("review follow-ups", () => {
  it("allowlist lookups ignore Object prototype names", () => {
    for (const k of ["constructor", "__proto__", "toString", "hasOwnProperty"]) expect(androidApp(k)).toBeNull();
    expect(androidApp(SMS)).toEqual({ kind: "sms", replyVia: "notification_action" });
  });

  it("a group stays a group, and a batch without a title keeps the known title", async () => {
    await post(phone.token, body([message({ threadKey: "g", threadTitle: "Crew", isGroup: true, externalId: "1" })]));
    await post(phone.token, body([message({ threadKey: "g", threadTitle: "", isGroup: false, externalId: "2", from: { handle: "Dana", handleKind: "name" } })]));
    await post(phone.token, body([message({ threadKey: "g", threadTitle: "", direction: "out", externalId: "3", from: { handle: "Me", handleKind: "name" } })]));
    const [t] = await deps.repos.channels.listThreads();
    expect(t).toMatchObject({ title: "Crew", isGroup: true, messageCount: 3 });
  });

  it("a new thread without a title is named after the other participant", async () => {
    await post(phone.token, body([message({ threadKey: "n", threadTitle: "" })]));
    const [t] = await deps.repos.channels.listThreads();
    expect(t!.title).toBe("Dana Ruiz");
  });

  it("dedupes a retried message from a fast phone clock even after the clamp moves", async () => {
    const ahead = message({ at: "2026-10-16T15:10:00Z" });
    expect((await post(phone.token, body([ahead]))).body).toMatchObject({ accepted: 1 });
    deps.setNow(new Date("2026-10-16T15:03:00Z"));
    expect((await post(phone.token, body([ahead]))).body).toMatchObject({ accepted: 0, duplicates: 1 });
  });

  it("the same external id in two tenants is stored in both", async () => {
    const record = await deps.tenants.createCustomerTenant();
    const cdeps = customerTenantDeps(deps, record);
    const { token } = await cdeps.repos.devices.create("phone");
    expect((await post(phone.token, body([message({ externalId: "same" })]))).body).toMatchObject({ accepted: 1 });
    expect((await post(token, body([message({ externalId: "same" })]))).body).toMatchObject({ accepted: 1 });
  });

  it("a failed message write frees its dedupe key and the lock, so the retry stores it", async () => {
    const spy = vi.spyOn(deps.repos.channels, "putMessage").mockRejectedValueOnce(new Error("kv down"));
    expect((await post(phone.token, body([message({ externalId: "r" })]))).status).toBe(500);
    spy.mockRestore();
    expect((await post(phone.token, body([message({ externalId: "r" })]))).body).toMatchObject({ accepted: 1, duplicates: 0 });
  });
});
