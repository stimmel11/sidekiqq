import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setDeps } from "@/lib/deps";
import { SESSION_COOKIE } from "@/lib/dashboard/session";
import { GET as alertsRoute } from "@/app/api/alerts/route";
import {
  ALERT_PATHS,
  alertPath,
  baselineCursor,
  DEFAULT_ALERT_PATH,
  fetchAlertsPage,
  mergeAlertCards,
  pollAlerts,
  showAlertCards,
  type AlertCard,
  type FetchLike,
} from "@/lib/alerts/browser-api";
import type { NewAlert } from "@/lib/repos/alerts";
import { middleware } from "@/middleware";
import { makeDeps, NO_PARAMS, pairDevice, req, type TestDeps } from "./fakes";
import { sessionFetch } from "./session-fetch";

/**
 * Web app slice 3b-ii (docs/WEBAPP.md §5 fallback): while the web app is open it reads
 * GET /api/alerts as the session every 60 s, shows only alerts that arrived after the page opened,
 * and keeps its cards hidden when this browser already gets Web Push.
 */

const SESSION_SECRET = "test-session-secret-0123456789abcdef";
const KEY = randomBytes(32);
const SAME = { origin: "http://localhost:3000", "sec-fetch-site": "same-origin" };

beforeEach(() => {
  process.env.SESSION_SECRET = SESSION_SECRET;
  process.env.TOKEN_ENCRYPTION_KEY = KEY.toString("base64");
});
afterEach(() => {
  delete process.env.SESSION_SECRET;
  delete process.env.TOKEN_ENCRYPTION_KEY;
  setDeps(null);
});

const alert = (n: number, extra: Partial<NewAlert> = {}): NewAlert => ({
  title: `Alert ${n}`,
  body: `Body ${n}`,
  kind: "email",
  priority: "normal",
  ...extra,
});

async function addAlerts(deps: TestDeps, n: number, start = 1) {
  for (let i = start; i < start + n; i++) await deps.repos.alerts.add(alert(i));
}

describe("GET /api/alerts as the dashboard session", () => {
  it("the middleware lets the session cookie reach /api/alerts and nothing next to it", async () => {
    const withCookie = (p: string) => req("GET", p, { headers: { cookie: `${SESSION_COOKIE}=x`, ...SAME } });
    expect((await middleware(withCookie("/api/alerts"))).headers.has("x-middleware-next")).toBe(true);
    for (const p of ["/api/alerts/1", "/api/alertsx", "/api/alerts/../speak2"]) {
      const res = await middleware(withCookie(p));
      expect(res.headers.has("x-middleware-next"), p).toBe(false);
      expect(res.status, p).toBe(401);
    }
  });

  it("a signed-in browser reads the same alert log as the owner's devices", async () => {
    const deps = makeDeps();
    setDeps(deps);
    await addAlerts(deps, 3);
    const f = await sessionFetch();
    const res = await f("/api/alerts?limit=100", { method: "GET" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { items: { id: string; title: string }[]; cursor: string; more: boolean };
    expect(body.items.map((a) => a.title)).toEqual(["Alert 1", "Alert 2", "Alert 3"]);
    expect(body.cursor).toBe("3");
    expect(body.more).toBe(false);
  });

  it("it is a read: like the other session GETs it skips the same-origin check (SameSite=Strict cookie, no CORS)", async () => {
    const deps = makeDeps();
    setDeps(deps);
    // Writes are refused cross-site; a GET can't change anything and its reply can't be read cross-origin.
    const f = await sessionFetch({ headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" } });
    const res = await f("/api/alerts", { method: "GET" });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect((await f("/api/alerts", { method: "POST" })).status).toBe(405);
    // Only GET is exported: the route module has no write handler a cross-site form could reach.
    const mod = await import("@/app/api/alerts/route");
    expect(Object.keys(mod).filter((k) => /^(POST|PUT|PATCH|DELETE)$/.test(k))).toEqual([]);
  });

  it("401 with a forged or missing session, and device tokens still work", async () => {
    const deps = makeDeps();
    setDeps(deps);
    await addAlerts(deps, 2);
    expect((await alertsRoute(req("GET", "/api/alerts", { headers: { cookie: `${SESSION_COOKIE}=forged`, ...SAME } }), NO_PARAMS)).status).toBe(401);
    expect((await alertsRoute(req("GET", "/api/alerts"), NO_PARAMS)).status).toBe(401);
    const { token } = await pairDevice(deps, "reachy");
    const res = await alertsRoute(req("GET", "/api/alerts?since=1", { token }), NO_PARAMS);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { items: { id: string }[] }).items.map((a) => a.id)).toEqual(["2"]);
  });

  it("a bad Authorization header never falls back to the cookie", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const f = await sessionFetch({ headers: { authorization: "Bearer not-a-token" } });
    expect((await f("/api/alerts", { method: "GET" })).status).toBe(401);
  });
});

describe("alerts browser API", () => {
  it("baseline keeps only the cursor, then a poll returns just the new alerts", async () => {
    const deps = makeDeps();
    setDeps(deps);
    await addAlerts(deps, 4);
    const f = await sessionFetch();
    const base = await baselineCursor(f);
    expect(base).toEqual({ ok: true, items: [], cursor: "4" });
    expect(await pollAlerts("4", f)).toEqual({ ok: true, items: [], cursor: "4" });
    await addAlerts(deps, 2, 5);
    const r = await pollAlerts("4", f);
    expect(r.ok && r.items.map((a) => a.title)).toEqual(["Alert 5", "Alert 6"]);
    expect(r.ok && r.cursor).toBe("6");
  });

  it("the baseline pages through more than one page of the log", async () => {
    const deps = makeDeps();
    setDeps(deps);
    await addAlerts(deps, 205);
    const f = await sessionFetch();
    expect(await baselineCursor(f)).toEqual({ ok: true, items: [], cursor: "205" });
    expect(f.calls.map((c) => c.path)).toEqual(["/api/alerts?limit=100", "/api/alerts?limit=100&since=100", "/api/alerts?limit=100&since=200"]);
  });

  it("an empty log still yields a cursor, so the next alert shows", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const f = await sessionFetch();
    const base = await baselineCursor(f);
    expect(base).toEqual({ ok: true, items: [], cursor: "0" });
    await addAlerts(deps, 1);
    const r = await pollAlerts("0", f);
    expect(r.ok && r.items.map((a) => a.id)).toEqual(["1"]);
  });

  it("a poll stops after its page budget and resumes from the last cursor", async () => {
    const deps = makeDeps();
    setDeps(deps);
    await addAlerts(deps, 250);
    const f = await sessionFetch();
    const r1 = await pollAlerts("0", f, 2);
    expect(r1.ok && r1.items.length).toBe(200);
    expect(r1.ok && r1.cursor).toBe("200");
    const r2 = await pollAlerts("200", f, 2);
    expect(r2.ok && r2.items.map((a) => a.id)).toEqual(Array.from({ length: 50 }, (_, i) => String(201 + i)));
  });

  it("a failed later page keeps what was read and the cursor of the last good page", async () => {
    const pages: Record<string, unknown> = {
      "/api/alerts?limit=100&since=5": { items: [{ id: "6", title: "A", body: "", kind: "email" }], cursor: "6", more: true },
    };
    const f: FetchLike = async (p) => (p in pages ? new Response(JSON.stringify(pages[p])) : new Response("{}", { status: 500 }));
    expect(await pollAlerts("5", f)).toEqual({ ok: true, items: [{ id: "6", title: "A", body: "", kind: "email", critical: false }], cursor: "6" });
    expect(await pollAlerts("9", f)).toEqual({ ok: false, status: 500 });
  });

  it("reports 401 so the page stops polling, and network errors as status 0", async () => {
    const deps = makeDeps();
    setDeps(deps);
    const signedOut = await sessionFetch({ secret: "some-other-secret-0123456789abcdefgh" });
    expect(await baselineCursor(signedOut)).toEqual({ ok: false, status: 401 });
    const down: FetchLike = async () => {
      throw new TypeError("offline");
    };
    expect(await pollAlerts("1", down)).toEqual({ ok: false, status: 0 });
  });

  it("drops malformed rows, clips long text, flags CRITICAL, and refuses malformed replies", async () => {
    const reply = (body: unknown): FetchLike => async () => new Response(JSON.stringify(body));
    const long = "x".repeat(2000);
    const r = await fetchAlertsPage(
      "1",
      reply({
        items: [
          { id: "2", title: long, body: long, kind: "commitment_overdue", importance: "CRITICAL" },
          { id: "abc", title: "bad id", body: "", kind: "email" },
          { id: "3", title: "   ", body: "blank title", kind: "email" },
          { id: "4", title: 5, body: "", kind: "email" },
          null,
          { id: "5", title: "ok", body: "fine", kind: "something_new" },
        ],
        cursor: "5",
        more: false,
      }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.items.map((a) => a.id)).toEqual(["2", "5"]);
    expect(r.items[0]!.title.length).toBe(120);
    expect(r.items[0]!.body.length).toBe(600);
    expect(r.items[0]!.critical).toBe(true);
    expect(r.items[1]!.critical).toBe(false);
    for (const bad of [null, { items: [], cursor: "x", more: false }, { items: [], cursor: "1" }, { cursor: "1", more: false }]) {
      expect((await fetchAlertsPage(null, reply(bad))).ok).toBe(false);
    }
    // A cursor that isn't one the brain issued is never sent.
    let called = false;
    const spy: FetchLike = async () => {
      called = true;
      return new Response("{}");
    };
    expect(await fetchAlertsPage("1&limit=5", spy)).toEqual({ ok: false, status: 0 });
    expect(called).toBe(false);
  });

  it("merges cards newest first, without repeats or dismissed ones, capped at 5", () => {
    const card = (id: number): AlertCard => ({ id: String(id), title: `A${id}`, body: "", kind: "email", critical: false });
    const prev = [card(3), card(2)];
    expect(mergeAlertCards(prev, [card(4), card(3)], new Set(["2"])).map((c) => c.id)).toEqual(["4", "3"]);
    expect(mergeAlertCards([], [1, 2, 3, 4, 5, 6, 7].map(card), new Set()).map((c) => c.id)).toEqual(["7", "6", "5", "4", "3"]);
    expect(mergeAlertCards([card(9), card(10)], [card(11)], new Set()).map((c) => c.id)).toEqual(["11", "10", "9"]);
  });

  it("hides cards only when Web Push really reaches this browser (granted + server and browser subscriptions)", () => {
    expect(showAlertCards({ permission: "granted", serverHasSubscription: true, browserSubscribed: true })).toBe(false);
    // The browser still holds a subscription the brain forgot (signed out and back in, 404/410, VAPID off or rotated).
    expect(showAlertCards({ permission: "granted", serverHasSubscription: false, browserSubscribed: true })).toBe(true);
    expect(showAlertCards({ permission: "granted", serverHasSubscription: true, browserSubscribed: false })).toBe(true);
    expect(showAlertCards({ permission: "denied", serverHasSubscription: true, browserSubscribed: true })).toBe(true);
    expect(showAlertCards({ permission: "default", serverHasSubscription: false, browserSubscribed: false })).toBe(true);
    expect(showAlertCards({ permission: null, serverHasSubscription: false, browserSubscribed: false })).toBe(true);
  });

  it("a log that went backwards (store reset) becomes a fresh baseline, not a day of old cards", async () => {
    const deps = makeDeps();
    setDeps(deps);
    await addAlerts(deps, 3);
    const f = await sessionFetch();
    // The page holds cursor 50 from before the reset; the brain now only has 1..3.
    expect(await pollAlerts("50", f)).toEqual({ ok: true, items: [], cursor: "3" });
    await addAlerts(deps, 1, 4);
    const r = await pollAlerts("3", f);
    expect(r.ok && r.items.map((a) => a.id)).toEqual(["4"]);
  });

  it("links each kind to the same fixed dashboard path as the service worker", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const sw = readFileSync(path.join(here, "../src/lib/pwa/sw.template.js"), "utf8");
    const block = /const ALERT_PATHS = (\{[\s\S]*?\});/.exec(sw)![1]!;
    const swPaths = Object.fromEntries([...block.matchAll(/(\w+):\s*"([^"]+)"/g)].map((m) => [m[1], m[2]]));
    expect(swPaths).toEqual({ ...ALERT_PATHS });
    expect(/const DEFAULT_ALERT_PATH = "([^"]+)"/.exec(sw)![1]).toBe(DEFAULT_ALERT_PATH);
    expect(alertPath("commitment_overdue")).toBe("/dashboard/commitments");
    expect(alertPath("https://evil.example")).toBe("/dashboard");
    expect(alertPath("__proto__")).toBe("/dashboard");
    expect(alertPath("toString")).toBe("/dashboard");
    expect(alertPath(undefined)).toBe("/dashboard");
  });
});
