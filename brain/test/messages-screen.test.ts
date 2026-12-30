import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { setDeps } from "@/lib/deps";
import { POST as ingest } from "@/app/api/messages/ingest/route";
import { POST as pair } from "@/app/api/devices/pair/route";
import { issueOwnerPairCode } from "@/lib/pairing";
import { globalKey, tenantPrefixFor } from "@/lib/platform/keys";
import { SESSION_COOKIE } from "@/lib/dashboard/session";
import { loadMessagesOverview, loadThreadView, MESSAGES_THREAD_LIMIT, THREAD_VIEW_MESSAGE_LIMIT } from "@/lib/dashboard/messages";
import { customerTenantDeps, ownerTenantDeps } from "@/lib/tenancy";
import type { DeviceRecord } from "@/lib/models";
import { makeDeps, NO_PARAMS, pairDevice, req, type TestDeps } from "./fakes";
import { signSession } from "./session-helpers";

/**
 * Read-only dashboard Messages screen (docs/CHANNELS.md §5.2, build step 2): lists what the owner's
 * phones reported and shows one conversation. Nothing on it changes or sends anything, untrusted
 * text is rendered as text, and one tenant's conversations never appear for another.
 */

const NOW = new Date("2026-10-16T15:00:00Z");
const SMS = "com.google.android.apps.messaging";
const SECRET = "test-session-secret-0123456789abcdef";
const jar = new Map<string, string>();

class Redirect extends Error {
  constructor(readonly to: string) {
    super(`redirect ${to}`);
  }
}
class NotFound extends Error {}

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) => (jar.has(n) ? { name: n, value: jar.get(n)! } : undefined),
    set: (n: string, v: string) => jar.set(n, v),
    delete: (n: string) => jar.delete(n),
  }),
  headers: async () => new Headers(),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Redirect(to);
  },
  notFound: () => {
    throw new NotFound("not found");
  },
}));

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

async function post(token: string, messages: unknown[], appPackage = SMS) {
  const res = await ingest(req("POST", "/api/messages/ingest", { token, body: { channel: { appPackage, label: "Pixel — Messages" }, messages } }), NO_PARAMS);
  expect(res.status).toBe(200);
}

let deps: TestDeps;
let phone: { token: string; device: DeviceRecord };

afterEach(() => {
  setDeps(null);
  delete process.env.SESSION_SECRET;
});

beforeEach(async () => {
  jar.clear();
  process.env.SESSION_SECRET = SECRET;
  deps = makeDeps({ now: NOW });
  setDeps(deps);
  phone = (await pairDevice(deps, "phone")) as { token: string; device: DeviceRecord };
});

describe("loadMessagesOverview", () => {
  it("is empty with no channels", async () => {
    expect(await loadMessagesOverview(await ownerTenantDeps(deps))).toEqual({ channels: [], threads: [], moreThreads: 0 });
  });

  it("lists what the owner's phone reported, newest thread first, without thread keys or participant handles", async () => {
    await post(phone.token, [
      message(),
      message({ threadKey: "conv-2", threadTitle: "Lee", from: { handle: "+13035550111", handleKind: "phone", name: "Lee" }, at: "2026-10-16T14:59:00Z", text: "Running late" }),
    ]);
    const o = await loadMessagesOverview(await ownerTenantDeps(deps));
    expect(o.channels).toHaveLength(1);
    expect(o.channels[0]).toMatchObject({ kindLabel: "Text messages", label: "Pixel — Messages", statusLabel: null });
    expect(o.threads.map((t) => t.title)).toEqual(["Lee", "Dana Ruiz"]);
    expect(o.threads[0]).toMatchObject({ isGroup: false, muted: false, messageCount: 1, lastMessageAt: "2026-10-16T14:59:00.000Z" });
    const json = JSON.stringify(o);
    expect(json).not.toContain("+13035550100");
    expect(json).not.toMatch(/"key"/);
    const stored = await deps.repos.channels.listThreads();
    for (const t of stored) expect(json).not.toContain(t.key);
  });

  it("returns only the summary fields (no spread of the stored thread)", async () => {
    await post(phone.token, [message()]);
    const o = await loadMessagesOverview(await ownerTenantDeps(deps));
    expect(Object.keys(o.threads[0]!).sort()).toEqual(["channel", "id", "isGroup", "lastMessageAt", "messageCount", "muted", "title"]);
    expect(Object.keys(o.channels[0]!).sort()).toEqual(["id", "kindLabel", "label", "statusLabel"]);
  });

  it("reads the owner's own t: prefix once the owner tenant has moved there, where its phone's messages land", async () => {
    const rec = await deps.tenants.ensureOwnerTenant();
    await deps.kv.set(globalKey("tenant", rec.id), JSON.stringify({ ...rec, prefix: tenantPrefixFor(rec.id) }));
    const { code } = await issueOwnerPairCode(deps, 600, "Moved phone");
    const res = await pair(req("POST", "/api/devices/pair", { body: { code, device: "phone" }, headers: { "x-forwarded-for": "1.1.1.1" } }));
    expect(res.status).toBe(200);
    const { token } = (await res.json()) as { token: string };
    await post(token, [message({ text: "moved" })]);
    const moved = await ownerTenantDeps(deps);
    expect(moved.tenant.prefix).toBe(tenantPrefixFor(rec.id));
    const o = await loadMessagesOverview(moved);
    expect(o.threads.map((t) => t.title)).toEqual(["Dana Ruiz"]);
    expect((await loadThreadView(moved, o.threads[0]!.id))!.messages.map((m) => m.text)).toEqual(["moved"]);
    expect(await deps.repos.channels.listThreads()).toEqual([]);
  });

  it("shows paused channels and muted threads as such", async () => {
    await post(phone.token, [message()]);
    const [chan] = await deps.repos.channels.listChannels();
    const [thr] = await deps.repos.channels.listThreads();
    await deps.repos.channels.setChannelStatus(chan!.id, "paused");
    await deps.repos.channels.setMuted(thr!.id, true);
    const o = await loadMessagesOverview(await ownerTenantDeps(deps));
    expect(o.channels[0]!.statusLabel).toBe("Paused");
    expect(o.threads[0]).toMatchObject({ muted: true, channel: { statusLabel: "Paused" } });
  });

  it("skips threads whose channel record is gone", async () => {
    await post(phone.token, [message()]);
    const [thr] = await deps.repos.channels.listThreads();
    await deps.repos.channels.putThread({ ...thr!, id: "thr_orphan", channelId: "chn_000000000000000000000000" });
    const o = await loadMessagesOverview(await ownerTenantDeps(deps));
    expect(o.threads.map((t) => t.id)).toEqual([thr!.id]);
    expect(await loadThreadView(await ownerTenantDeps(deps), "thr_orphan")).toBeNull();
  });

  it(`caps the list at ${MESSAGES_THREAD_LIMIT} threads and says how many are left out`, async () => {
    const [first] = (await post(phone.token, [message()]), await deps.repos.channels.listThreads());
    for (let i = 0; i < MESSAGES_THREAD_LIMIT + 4; i++) {
      await deps.repos.channels.putThread({ ...first!, id: `thr_x${i}`, lastMessageAt: new Date(NOW.getTime() - (i + 10) * 60_000).toISOString() });
    }
    const o = await loadMessagesOverview(await ownerTenantDeps(deps));
    expect(o.threads).toHaveLength(MESSAGES_THREAD_LIMIT);
    expect(o.threads[0]!.id).toBe(first!.id);
    expect(o.moreThreads).toBe(5);
  });
});

describe("loadThreadView", () => {
  it("shows a conversation oldest first, with the owner's own messages as You", async () => {
    await post(phone.token, [
      message({ at: "2026-10-16T14:50:00Z", text: "first" }),
      message({ at: "2026-10-16T14:55:00Z", text: "my reply", from: { handle: "me", handleKind: "name" }, direction: "out" }),
      message({ at: "2026-10-16T14:58:00Z", text: "third", textComplete: false, attachments: [{ kind: "image" }] }),
    ]);
    const [thr] = await deps.repos.channels.listThreads();
    const v = await loadThreadView(await ownerTenantDeps(deps), thr!.id);
    expect(v).not.toBeNull();
    expect(v!.messages.map((m) => m.text)).toEqual(["first", "my reply", "third"]);
    expect(v!.messages[0]!.sender).toBe("Dana Ruiz");
    expect(v!.messages[1]).toMatchObject({ sender: "You", direction: "out" });
    expect(v!.messages[2]).toMatchObject({ textComplete: false, attachments: ["Photo"] });
    expect(v!.olderHidden).toBe(0);
  });

  it("hides text past the retention window even before the thread is trimmed", async () => {
    await post(phone.token, [message({ text: "fresh" })]);
    const [thr] = await deps.repos.channels.listThreads();
    const [m] = await deps.repos.channels.messages(thr!.id);
    const days = deps.repos.channels.limits.retentionDays;
    await deps.repos.channels.putMessage({ ...m!, id: "msg_old", at: new Date(NOW.getTime() - (days + 1) * 86_400_000).toISOString(), text: "expired" });
    expect((await deps.repos.channels.messages(thr!.id)).map((x) => x.text)).toContain("expired");
    const v = (await loadThreadView(await ownerTenantDeps(deps), thr!.id))!;
    expect(v.messages.map((x) => x.text)).toEqual(["fresh"]);
    expect(v.olderHidden).toBe(0);
  });

  it("falls back to the handle when the sender has no name", async () => {
    await post(phone.token, [message({ from: { handle: "+13035550100", handleKind: "phone" } })]);
    const [thr] = await deps.repos.channels.listThreads();
    expect((await loadThreadView(await ownerTenantDeps(deps), thr!.id))!.messages[0]!.sender).toBe("+13035550100");
  });

  it(`shows only the newest ${THREAD_VIEW_MESSAGE_LIMIT} messages`, async () => {
    await post(phone.token, [message()]);
    const [thr] = await deps.repos.channels.listThreads();
    const [m] = await deps.repos.channels.messages(thr!.id);
    for (let i = 1; i <= THREAD_VIEW_MESSAGE_LIMIT + 2; i++) {
      await deps.repos.channels.putMessage({ ...m!, id: `msg_${i}`, at: new Date(NOW.getTime() - 3 * 86_400_000 + i * 1000).toISOString(), text: `n${i}` });
    }
    const v = (await loadThreadView(await ownerTenantDeps(deps), thr!.id))!;
    expect(v.messages).toHaveLength(THREAD_VIEW_MESSAGE_LIMIT);
    expect(v.olderHidden).toBe(3);
    expect(v.messages.at(-1)!.text).toBe(m!.text);
  });

  it("refuses ids that aren't thread ids and unknown threads", async () => {
    const d = await ownerTenantDeps(deps);
    for (const id of ["", "chn_x", "thr_", "thr_../x", "thr_a:b", "__proto__", `thr_${"a".repeat(65)}`]) {
      expect(await loadThreadView(d, id)).toBeNull();
    }
    expect(await loadThreadView(d, "thr_unknown")).toBeNull();
  });

  it("never shows another tenant's conversations", async () => {
    const record = await deps.tenants.createCustomerTenant();
    const cdeps = customerTenantDeps(deps, record);
    await post(phone.token, [message({ text: "owner text" })]);
    const [ownerThread] = await deps.repos.channels.listThreads();
    expect((await loadMessagesOverview(cdeps)).threads).toEqual([]);
    expect(await loadThreadView(cdeps, ownerThread!.id)).toBeNull();

    // And the other way: a customer's thread stored under its own prefix is invisible to the owner.
    const cchan = await cdeps.repos.channels.ensureDeviceChannel({ deviceId: "dev_c", kind: "sms", source: "android_notification", replyVia: "notification_action", label: "Customer phone" });
    const cthr = await cdeps.repos.channels.findOrCreateThread("b".repeat(64), {
      channelId: cchan.id,
      title: "Customer thread",
      participants: [],
      isGroup: false,
      lastMessageAt: NOW.toISOString(),
    });
    const o = await loadMessagesOverview(await ownerTenantDeps(deps));
    expect(o.threads.map((t) => t.title)).toEqual(["Dana Ruiz"]);
    expect(await loadThreadView(await ownerTenantDeps(deps), cthr.id)).toBeNull();
  });
});

describe("Messages pages", () => {
  async function render(p: Promise<ReactElement>): Promise<string> {
    return renderToStaticMarkup(await p);
  }

  it("need the owner session", async () => {
    const { default: MessagesPage } = await import("@/app/(dashboard)/dashboard/messages/page");
    const { default: ThreadPage } = await import("@/app/(dashboard)/dashboard/messages/[threadId]/page");
    await expect(MessagesPage()).rejects.toMatchObject({ to: "/login" });
    await expect(ThreadPage({ params: Promise.resolve({ threadId: "thr_x" }) })).rejects.toMatchObject({ to: "/login" });
  });

  it("render untrusted text as text, with no form, reply box or link from message content", async () => {
    jar.set(SESSION_COOKIE, (await signSession(deps, SECRET)).value);
    const evil = `<script>alert(1)</script> visit https://evil.example/pay <a href="https://evil.example">x</a>`;
    await post(phone.token, [message({ threadTitle: `<img src=x onerror=alert(1)>`, text: evil })]);
    const [thr] = await deps.repos.channels.listThreads();
    const { default: MessagesPage } = await import("@/app/(dashboard)/dashboard/messages/page");
    const { default: ThreadPage } = await import("@/app/(dashboard)/dashboard/messages/[threadId]/page");

    const list = await render(MessagesPage());
    expect(list).toContain(`href="/dashboard/messages/${thr!.id}"`);
    expect(list).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(list).not.toContain("<img");

    const page = await render(ThreadPage({ params: Promise.resolve({ threadId: thr!.id }) }));
    expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(page).not.toContain("<script");
    expect(page).not.toContain('href="https://evil.example');
    expect(page).not.toMatch(/<form|<textarea|<input|<button/);
    for (const html of [list, page]) expect(html).not.toContain(thr!.key);

    await expect(ThreadPage({ params: Promise.resolve({ threadId: "thr_missing" }) })).rejects.toBeInstanceOf(NotFound);
  });

  it("the page files stay read-only: no server actions, no fetch, no raw HTML", () => {
    const dir = join(__dirname, "../src/app/(dashboard)/dashboard/messages");
    for (const f of ["page.tsx", "[threadId]/page.tsx"]) {
      const src = readFileSync(join(dir, f), "utf8");
      expect(src).toContain("requireOwnerSession()");
      expect(src).toContain("ownerTenantDeps(getDeps())");
      for (const banned of ['"use server"', '"use client"', "dangerouslySetInnerHTML", "fetch(", "<form", "action=", "/api/"]) {
        expect(src, `${f} contains ${banned}`).not.toContain(banned);
      }
    }
    const lib = readFileSync(join(__dirname, "../src/lib/dashboard/messages.ts"), "utf8");
    for (const banned of ["putMessage", "putThread", "setMuted", "setChannelStatus", "ensureDeviceChannel", "findOrCreateThread", "kv."]) {
      expect(lib, `messages.ts calls ${banned}`).not.toContain(banned);
    }
  });
});

describe("dashboard nav", () => {
  it("links the Messages screen (owner nav only; the nav lives in lib/dashboard/nav.ts)", async () => {
    const { dashboardNav } = await import("@/lib/dashboard/nav");
    expect(dashboardNav("owner", null)).toContainEqual({ href: "/dashboard/messages", label: "Messages", icon: "messages", tabBar: false });
    expect(dashboardNav("customer", null).some((i) => i.href === "/dashboard/messages")).toBe(false);
  });
});
