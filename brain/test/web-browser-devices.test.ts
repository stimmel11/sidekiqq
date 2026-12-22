import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setDeps } from "@/lib/deps";
import { authenticatePrincipal, requireOwnerOrSession } from "@/lib/auth";
import { draftFingerprint } from "@/lib/confirmation";
import { invokeCapability } from "@/lib/connectors/invoke";
import { encrypt } from "@/lib/crypto";
import { SESSION_COOKIE, verifySession } from "@/lib/dashboard/session";
import type { KV } from "@/lib/kv";
import { loadSession } from "@/lib/platform/sessions";
import { signSession } from "./session-helpers";
import { browserLabel, DASHBOARD_DEVICE_NAME, endWebSession, findSessionWebDeviceId, isSessionEnded, SessionEndedError, sessionNotEnded, sessionWebDevice } from "@/lib/dashboard/web-device";
import { GET as listDrafts } from "@/app/api/drafts/route";
import { POST as approve } from "@/app/api/drafts/[id]/approve/route";
import { makeDeps, params, req, type TestDeps } from "./fakes";

/** Web app slice 2c-iii (docs/WEBAPP.md §4.2): one `web` device per signed-in browser. */

const SESSION_SECRET = "test-session-secret-0123456789abcdef";
const KEY = randomBytes(32);
const SAME = { origin: "http://localhost:3000", "sec-fetch-site": "same-origin" };
const ANDROID_CHROME = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";
const IPHONE_SAFARI = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const SUB = { endpoint: "https://web.push.apple.com/QGuQyavXutnMH3", keys: { p256dh: Buffer.concat([Buffer.from([4]), randomBytes(64)]).toString("base64url"), auth: randomBytes(16).toString("base64url") } };

beforeEach(() => {
  process.env.SESSION_SECRET = SESSION_SECRET;
  process.env.TOKEN_ENCRYPTION_KEY = KEY.toString("base64");
});
afterEach(() => {
  delete process.env.SESSION_SECRET;
  delete process.env.TOKEN_ENCRYPTION_KEY;
});

/** One signed-in browser: its cookie header and the session the store hands back. */
async function browser(deps: { kv: KV; clock: () => Date }) {
  const t = await signSession(deps, SESSION_SECRET);
  return { value: t.value, cookie: `${SESSION_COOKIE}=${t.value}`, session: t.session };
}

async function principal(deps: TestDeps, cookie: string, ua?: string) {
  return authenticatePrincipal(req("GET", "/api/drafts", { headers: { cookie, ...(ua ? { "user-agent": ua } : {}) } }), deps, { key: KEY });
}

function live<T extends { revoked: boolean; kind: string }>(devices: T[]): T[] {
  return devices.filter((d) => !d.revoked && d.kind === "web");
}

describe("loadSession", () => {
  it("returns the session id and absolute expiry, and null for anything verifySession refuses", async () => {
    const deps = makeDeps();
    const t = await browser(deps);
    const s = await loadSession(deps.kv, t.value, SESSION_SECRET, deps.clock());
    expect(s).toMatchObject({ nonce: t.value.split(".")[1], expiresAt: t.session.expiresAt, role: "owner" });
    expect(await verifySession(t.value, SESSION_SECRET)).toBe(true);
    const [v, id, sig] = t.value.split(".") as [string, string, string];
    for (const bad of [`${v}.${id}x.${sig}`, `${v}.${id}.${sig}x`, `${v}.short.${sig}`, `${v}.${id.replace(/.$/, "!")}.${sig}`, ""]) {
      expect(await loadSession(deps.kv, bad, SESSION_SECRET, deps.clock()), bad).toBeNull();
      expect(await verifySession(bad, SESSION_SECRET), bad).toBe(false);
    }
    expect(await loadSession(deps.kv, t.value, "another-secret-0123456789abcdefghij", deps.clock())).toBeNull();
  });
});

describe("browserLabel", () => {
  it.each([
    [ANDROID_CHROME, "Chrome on Android"],
    [IPHONE_SAFARI, "Safari on iPhone"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0 Mobile/15E148 Safari/604.1", "Chrome on iPhone"],
    ["Mozilla/5.0 (Linux; Android 14; SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36", "Samsung Internet on Android"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0", "Edge on Windows"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:132.0) Gecko/20100101 Firefox/132.0", "Firefox on Mac"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15", "Safari on Mac"],
    ["curl/8.5.0", "Web browser"],
    ["", "Web browser"],
    [null, "Web browser"],
    ["<script>Owner web dashboard</script>", "Web browser"],
  ])("%s → %s", (ua, label) => {
    expect(browserLabel(ua)).toBe(label);
  });
});

describe("one web device per browser", () => {
  it("each signed-in browser gets its own named device; the same browser keeps its device", async () => {
    const deps = makeDeps();
    const phone = await browser(deps);
    const iphone = await browser(deps);
    const a1 = await principal(deps, phone.cookie, ANDROID_CHROME);
    const a2 = await principal(deps, phone.cookie, IPHONE_SAFARI); // UA changes don't re-mint
    const b = await principal(deps, iphone.cookie, IPHONE_SAFARI);
    expect(a1.device).toMatchObject({ kind: "web", name: "Chrome on Android" });
    expect(a2.device.id).toBe(a1.device.id);
    expect(b.device).toMatchObject({ kind: "web", name: "Safari on iPhone" });
    expect(b.device.id).not.toBe(a1.device.id);
    expect(live(await deps.repos.devices.list())).toHaveLength(2);
    expect(await findSessionWebDeviceId(deps, phone.session, KEY)).toBe(a1.device.id);
    expect(await findSessionWebDeviceId(deps, iphone.session, KEY)).toBe(b.device.id);
    // No device token or session nonce is stored in the clear.
    for (const k of deps.kv.keys()) {
      expect(k).not.toContain(phone.session.nonce);
      const v = (await deps.kv.get(k).catch(() => null)) ?? "";
      expect(v).not.toContain("skq_");
      expect(v).not.toContain(phone.session.nonce);
    }
  });

  it("concurrent first requests from one browser end with one live device", async () => {
    const deps = makeDeps();
    const b = await browser(deps);
    // The owner tenant record already exists (as after the first sign-in), so every request takes
    // the same path to sessionWebDevice and the race below really happens.
    await deps.tenants.ensureOwnerTenant();
    // Slow reads, so every request sees "no device yet" before any of them writes.
    const get = deps.kv.get.bind(deps.kv);
    deps.kv.get = async (k: string) => {
      const v = await get(k);
      await new Promise((r) => setTimeout(r, 5));
      return v;
    };
    const results = await Promise.all(Array.from({ length: 6 }, () => principal(deps, b.cookie, ANDROID_CHROME)));
    const ids = new Set(results.map((r) => r.device.id));
    expect(ids.size).toBe(1);
    const alive = live(await deps.repos.devices.list());
    expect(alive.map((d) => d.id)).toEqual([...ids]);
    // The race really happened: the losers minted and then revoked their own devices.
    expect((await deps.repos.devices.list()).length).toBeGreaterThan(1);
  });

  it("an unreadable map entry (key rotated) is replaced by a fresh device", async () => {
    const deps = makeDeps();
    const b = await browser(deps);
    const first = await sessionWebDevice(deps, b.session, null, { key: randomBytes(32) });
    const second = await sessionWebDevice(deps, b.session, null, { key: KEY });
    expect(second.id).not.toBe(first.id);
    // The unreachable old device is revoked: one browser never holds two live devices.
    expect((await deps.repos.devices.get(first.id))?.revoked).toBe(true);
    expect(live(await deps.repos.devices.list()).map((d) => d.id)).toEqual([second.id]);
    expect((await sessionWebDevice(deps, b.session, null, { key: KEY })).id).toBe(second.id);
  });

  it("retires the old shared dashboard device (web or legacy phone kind) and its stored token", async () => {
    const deps = makeDeps();
    const shared = await deps.repos.devices.create("web", DASHBOARD_DEVICE_NAME);
    const legacy = await deps.repos.devices.create("phone", DASHBOARD_DEVICE_NAME);
    const realPhone = await deps.repos.devices.create("phone", "Pixel 8");
    await deps.kv.set(`${deps.tenant.prefix}:dashboard:device-token`, encrypt(shared.token, KEY, "dashboard-device-token"));
    await deps.webPushSubs.set(shared.device.id, SUB);
    const b = await browser(deps);
    const mine = await principal(deps, b.cookie, ANDROID_CHROME);
    expect(await deps.repos.devices.findByToken(shared.token)).toBeNull();
    expect(await deps.repos.devices.findByToken(legacy.token)).toBeNull();
    expect(await deps.webPushSubs.get(shared.device.id)).toBeNull();
    expect(await deps.kv.get(`${deps.tenant.prefix}:dashboard:device-token`)).toBeNull();
    expect(await deps.repos.devices.findByToken(realPhone.token)).not.toBeNull();
    expect(await deps.repos.devices.findByToken(mine.device.id)).toBeNull(); // sanity: ids aren't tokens
    expect((await deps.repos.devices.get(mine.device.id))?.revoked).toBe(false);
  });

  it("devices of expired sessions are revoked (and their push subscription cleared) when a new browser signs in", async () => {
    const deps = makeDeps();
    const now = new Date();
    const old = { nonce: "oldbrowsernonce0000001", expiresAt: new Date(now.getTime() + 60_000) };
    const oldDev = await sessionWebDevice(deps, old, ANDROID_CHROME, { key: KEY, now });
    await deps.webPushSubs.set(oldDev.id, SUB);
    const stillValid = { nonce: "validbrowsernonce00001", expiresAt: new Date(now.getTime() + 7 * 86400_000) };
    const validDev = await sessionWebDevice(deps, stillValid, IPHONE_SAFARI, { key: KEY, now });

    const later = new Date(now.getTime() + 2 * 3600_000);
    const fresh = { nonce: "freshbrowsernonce00001", expiresAt: new Date(later.getTime() + 7 * 86400_000) };
    const freshDev = await sessionWebDevice(deps, fresh, ANDROID_CHROME, { key: KEY, now: later });
    expect((await deps.repos.devices.get(oldDev.id))?.revoked).toBe(true);
    expect(await deps.webPushSubs.get(oldDev.id)).toBeNull();
    expect((await deps.repos.devices.get(validDev.id))?.revoked).toBe(false);
    expect((await deps.repos.devices.get(freshDev.id))?.revoked).toBe(false);
    expect(Object.keys(await deps.kv.hgetall(`${deps.tenant.prefix}:dashboard:web-sessions`)).sort()).toEqual([validDev.id, freshDev.id].sort());
  });
});

describe("signing out and revoking a browser", () => {
  it("endWebSession revokes that browser's device and push subscription; its cookie is refused, other browsers keep working", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const a = await browser(deps);
    const b = await browser(deps);
    const devA = (await principal(deps, a.cookie, ANDROID_CHROME)).device;
    const devB = (await principal(deps, b.cookie, IPHONE_SAFARI)).device;
    await deps.webPushSubs.set(devA.id, SUB);

    await endWebSession(deps, a.session, { key: KEY });
    expect((await deps.repos.devices.get(devA.id))?.revoked).toBe(true);
    expect(await deps.webPushSubs.get(devA.id)).toBeNull();
    // The old cookie can't mint a new device on the API routes.
    const res = await listDrafts(req("GET", "/api/drafts", { headers: { cookie: a.cookie } }), params({}));
    expect(res.status).toBe(401);
    expect(live(await deps.repos.devices.list()).map((d) => d.id)).toEqual([devB.id]);
    // The other browser is untouched.
    expect((await listDrafts(req("GET", "/api/drafts", { headers: { cookie: b.cookie } }), params({}))).status).toBe(200);
    expect((await principal(deps, b.cookie)).device.id).toBe(devB.id);
  });

  it("endWebSession before any device was minted still ends the session", async () => {
    const deps = makeDeps();
    const a = await browser(deps);
    await endWebSession(deps, a.session, { key: KEY });
    await expect(principal(deps, a.cookie)).rejects.toMatchObject({ status: 401 });
    expect(live(await deps.repos.devices.list())).toHaveLength(0);
  });

  it("revoking a browser's device signs that browser out of the API routes, and approve sends nothing", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const out = await invokeCapability(deps, "email.draft", { to: ["dana@acme.com"], subject: "Proposal", body: "Here it is." }, { caller: "ask" });
    const a = await browser(deps);
    const dev = (await principal(deps, a.cookie, ANDROID_CHROME)).device;
    await deps.repos.devices.revoke(dev.id);
    const confirmation = draftFingerprint((await deps.repos.drafts.get(out.draftId))!);
    const res = await approve(req("POST", "/x", { headers: { cookie: a.cookie, ...SAME }, body: { confirmation } }), params({ id: out.draftId }));
    expect(res.status).toBe(401);
    expect(deps.sender.sendDraft).not.toHaveBeenCalled();
    expect((await deps.repos.drafts.get(out.draftId))?.status).toBe("pending");
    expect(live(await deps.repos.devices.list())).toHaveLength(0);
  });

  it("a new sign-in on the same browser gets a new device and can approve with the fingerprint", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const out = await invokeCapability(deps, "email.draft", { to: ["dana@acme.com"], subject: "Proposal", body: "Here it is." }, { caller: "ask" });
    const first = await browser(deps);
    const old = (await principal(deps, first.cookie, ANDROID_CHROME)).device;
    await endWebSession(deps, first.session, { key: KEY });
    const again = await browser(deps);
    const confirmation = draftFingerprint((await deps.repos.drafts.get(out.draftId))!);
    const res = await approve(req("POST", "/x", { headers: { cookie: again.cookie, ...SAME, "user-agent": ANDROID_CHROME }, body: { confirmation } }), params({ id: out.draftId }));
    expect(res.status).toBe(200);
    expect(deps.sender.sendDraft).toHaveBeenCalledOnce();
    const now = live(await deps.repos.devices.list());
    expect(now).toHaveLength(1);
    expect(now[0]!.id).not.toBe(old.id);
  });
});

describe("review fixes", () => {
  it("a device paired later under the old shared name is not revoked (retirement runs only while the legacy token exists)", async () => {
    const deps = makeDeps();
    const paired = await deps.repos.devices.create("phone", DASHBOARD_DEVICE_NAME);
    await principal(deps, (await browser(deps)).cookie, ANDROID_CHROME);
    await principal(deps, (await browser(deps)).cookie, IPHONE_SAFARI);
    expect(await deps.repos.devices.findByToken(paired.token)).not.toBeNull();
  });

  it("signing out while a first request is minting leaves no live device", async () => {
    const deps = makeDeps();
    const b = await browser(deps);
    // Sign out right after the mint's device is created, before it claims the map entry.
    const create = deps.repos.devices.create.bind(deps.repos.devices);
    deps.repos.devices.create = async (...args: Parameters<typeof create>) => {
      const out = await create(...args);
      await endWebSession(deps, b.session, { key: KEY });
      return out;
    };
    await expect(sessionWebDevice(deps, b.session, ANDROID_CHROME, { key: KEY })).rejects.toBeInstanceOf(SessionEndedError);
    expect(live(await deps.repos.devices.list())).toHaveLength(0);
    expect(await findSessionWebDeviceId(deps, b.session, KEY)).toBeNull();
  });

  it("owner routes refuse a signed-out session cookie (connections, pair codes); the owner secret still works", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const a = await browser(deps);
    const r = () => req("GET", "/api/connections", { headers: { cookie: a.cookie } });
    expect(await requireOwnerOrSession(r())).toBe("session");
    await endWebSession(deps, a.session, { key: KEY });
    await expect(requireOwnerOrSession(r())).rejects.toMatchObject({ status: 401 });
    expect(await isSessionEnded(deps, a.session)).toBe(true);
    expect(await sessionNotEnded(() => deps, a.session)).toBe(false);
    const other = await browser(deps);
    expect(await sessionNotEnded(() => deps, other.session)).toBe(true);
  });

  it("sessionNotEnded: no store configured means nothing was ended; a store error fails closed", async () => {
    const deps = makeDeps();
    const a = await browser(deps);
    expect(await sessionNotEnded(() => { throw new Error("no redis"); }, a.session)).toBe(true);
    deps.kv.get = async () => { throw new Error("redis down"); };
    expect(await sessionNotEnded(() => deps, a.session)).toBe(false);
  });
});
