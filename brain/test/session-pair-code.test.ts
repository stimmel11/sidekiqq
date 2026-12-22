import { randomBytes } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDeps } from "@/lib/deps";
import { sha256 } from "@/lib/crypto";
import { globalKey } from "@/lib/platform/keys";
import { pairCodes } from "@/lib/platform/pair-codes";
import { getDeps } from "@/lib/deps";
import { SESSION_COOKIE } from "@/lib/dashboard/session";
import { revokeSessionCookie } from "@/lib/platform/sessions";
import { SESSION_EXPIRED, createPairCode, type FetchLike } from "@/lib/dashboard/browser-api";
import { resolveDeviceToken } from "@/lib/tenancy";
import { middleware } from "@/middleware";
import { POST as pairCode } from "@/app/api/devices/pair-code/route";
import { POST as pair } from "@/app/api/devices/pair/route";
import { makeDeps, NO_PARAMS, pairDevice, type TestDeps } from "./fakes";
import { signSession, signedOnly } from "./session-helpers";

/**
 * Accounts A3, session-auth pair-code (docs/WEBAPP.md §3.3): `POST /api/devices/pair-code` takes
 * the owner secret or the signed-in dashboard session (fail-closed same-origin check), mints the
 * code for the credential's own tenant only, and never accepts a device token.
 */

const OWNER_SECRET = "test-owner-secret-0123456789";
const SESSION_SECRET = "test-session-secret-0123456789abcdef";
const KEY = randomBytes(32); // TOKEN_ENCRYPTION_KEY for the browser `web` device map
const SAME = { origin: "http://localhost:3000", "sec-fetch-site": "same-origin" };

beforeEach(() => {
  process.env.OWNER_SECRET = OWNER_SECRET;
  process.env.SESSION_SECRET = SESSION_SECRET;
  process.env.TOKEN_ENCRYPTION_KEY = KEY.toString("base64");
});
afterEach(() => {
  delete process.env.OWNER_SECRET;
  delete process.env.SESSION_SECRET;
  delete process.env.TOKEN_ENCRYPTION_KEY;
  vi.restoreAllMocks();
});

const pairKey = (code: string) => globalKey("pair", sha256(code));

/** A v2 session issued into the current `setDeps` store (signed with `secret`). */
async function cookieValue(secret = SESSION_SECRET): Promise<string> {
  return (await signSession(getDeps(), secret)).value;
}

function request(headers: Record<string, string>, body?: unknown, path = "/api/devices/pair-code"): NextRequest {
  const h = new Headers(headers);
  if (body !== undefined) h.set("content-type", "application/json");
  return new NextRequest(new URL(path, "http://localhost:3000"), { method: "POST", headers: h, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
}

/** Middleware first, then the route, as in production. */
async function call(headers: Record<string, string>, body?: unknown): Promise<{ status: number; body: Record<string, unknown>; cache: string | null }> {
  const r = request(headers, body);
  const gate = await middleware(r);
  const res = gate.headers.has("x-middleware-next") ? await pairCode(r, NO_PARAMS) : gate;
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, cache: res.headers.get("cache-control") };
}

async function pairWith(code: string, device = "watch") {
  const res = await pair(new NextRequest(new URL("/api/devices/pair", "http://localhost:3000"), {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "9.9.9.9" },
    body: JSON.stringify({ code, device }),
  }));
  return { status: res.status, body: (await res.json()) as { token?: string; deviceId?: string } };
}

function setup(): TestDeps {
  const deps = makeDeps();
  setDeps(deps);
  return deps;
}

describe("POST /api/devices/pair-code as the dashboard session", () => {
  it("mints a global code for the owner tenant; it pairs once into the owner tenant", async () => {
    const deps = setup();
    const cookie = `${SESSION_COOKIE}=${await cookieValue()}`;
    const r = await call({ cookie, ...SAME }, { label: "Galaxy Watch" });
    expect(r.status).toBe(200);
    expect(r.cache).toBe("no-store");
    const code = r.body.code as string;
    expect(code).toMatch(/^\d{6}$/);
    expect(typeof r.body.expiresAt).toBe("string");
    expect(r.body.ttlSeconds).toBeGreaterThan(0);
    const ownerId = await deps.tenants.ownerTenantId();
    expect(JSON.parse((await deps.kv.get(pairKey(code)))!)).toEqual({ tenantId: ownerId, label: "Galaxy Watch" });

    const first = await pairWith(code);
    expect(first.status).toBe(200);
    expect((await resolveDeviceToken(deps, first.body.token!))?.deps.tenant.id).toBe(ownerId);
    expect(await deps.repos.devices.get(first.body.deviceId!)).toMatchObject({ kind: "watch", name: "Galaxy Watch" });
    expect((await pairWith(code)).status).toBe(401);
  });

  it("ignores anything in the body that tries to name a tenant", async () => {
    const deps = setup();
    const other = await deps.tenants.createCustomerTenant();
    const cookie = `${SESSION_COOKIE}=${await cookieValue()}`;
    const r = await call({ cookie, ...SAME, "x-tenant-id": other.id }, { label: "Phone", tenantId: other.id, tenant: other.id });
    expect(r.status).toBe(200);
    const entry = JSON.parse((await deps.kv.get(pairKey(r.body.code as string)))!) as { tenantId: string };
    expect(entry.tenantId).toBe(await deps.tenants.ownerTenantId());
    expect(entry.tenantId).not.toBe(other.id);
  });

  it("an empty body or blank label mints an unlabelled code", async () => {
    const deps = setup();
    const cookie = `${SESSION_COOKIE}=${await cookieValue()}`;
    const a = await call({ cookie, ...SAME });
    const b = await call({ cookie, ...SAME }, { label: "   " });
    for (const r of [a, b]) {
      expect(r.status).toBe(200);
      const entry = JSON.parse((await deps.kv.get(pairKey(r.body.code as string)))!) as { label: unknown };
      expect(entry.label ?? null).toBeNull();
    }
  });

  it.each([
    [{}],
    [{ "sec-fetch-site": "cross-site" }],
    [{ "sec-fetch-site": "same-site" }],
    [{ origin: "https://evil.example" }],
    [{ origin: "null" }],
    [{ origin: "https://evil.example", "sec-fetch-site": "same-origin" }],
    [{ origin: "http://localhost:3000", "sec-fetch-site": "cross-site" }],
  ])("refuses a cross-site or header-less session write %j (fail closed), minting nothing", async (site) => {
    setup();
    const next = vi.spyOn(pairCodes, "next");
    const cookie = `${SESSION_COOKIE}=${await cookieValue()}`;
    const r = await call({ cookie, ...site }, { label: "x" });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("cross_site");
    expect(next).not.toHaveBeenCalled();
  });

  it("refuses a forged, expired-secret or signed-out session", async () => {
    const deps = setup();
    const next = vi.spyOn(pairCodes, "next");
    const forged = await call({ cookie: `${SESSION_COOKIE}=${await cookieValue("another-session-secret-0123456789abcdef")}`, ...SAME });
    expect(forged.status).toBe(401);

    const value = await cookieValue();
    expect(await revokeSessionCookie(deps.kv, value, SESSION_SECRET)).toBe(true);
    const ended = await call({ cookie: `${SESSION_COOKIE}=${value}`, ...SAME });
    expect(ended.status).toBe(401);
    // Correctly signed, but no session record behind it (passes the edge check only).
    const recordless = await call({ cookie: `${SESSION_COOKIE}=${await signedOnly(SESSION_SECRET)}`, ...SAME });
    expect(recordless.status).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("never accepts a device token, with or without the session cookie next to it", async () => {
    const deps = setup();
    const next = vi.spyOn(pairCodes, "next");
    const { token } = await pairDevice(deps, "phone");
    const cookie = `${SESSION_COOKIE}=${await cookieValue()}`;
    expect((await call({ authorization: `Bearer ${token}` })).status).toBe(401);
    expect((await call({ authorization: `Bearer ${token}`, cookie, ...SAME })).status).toBe(401);
    // A non-bearer Authorization header never falls back to the cookie either.
    expect((await call({ authorization: "Basic Zm9vOmJhcg==", cookie, ...SAME })).status).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("with no credential at all: 401 (middleware) and 401 from the route itself", async () => {
    setup();
    expect((await call({ ...SAME })).status).toBe(401);
    expect((await pairCode(request({ ...SAME }), NO_PARAMS)).status).toBe(401);
  });

  it("the owner secret still works and is not subject to the browser check", async () => {
    const deps = setup();
    const r = await call({ "x-owner-secret": OWNER_SECRET }, { label: "Glasses" });
    expect(r.status).toBe(200);
    const entry = JSON.parse((await deps.kv.get(pairKey(r.body.code as string)))!) as { tenantId: string };
    expect(entry.tenantId).toBe(await deps.tenants.ownerTenantId());
    expect((await call({ authorization: `Bearer ${OWNER_SECRET}` })).status).toBe(200);
  });
});

describe("session pair-code edge cases", () => {
  afterEach(() => {
    delete process.env.APP_URL;
  });

  it("behind a proxy, an Origin equal to APP_URL is same-origin (as on the withPrincipal routes)", async () => {
    setup();
    process.env.APP_URL = "https://app.sidekiqq.example";
    const cookie = `${SESSION_COOKIE}=${await cookieValue()}`;
    expect((await call({ cookie, origin: "https://app.sidekiqq.example", "sec-fetch-site": "same-origin" })).status).toBe(200);
    expect((await call({ cookie, origin: "https://evil.example", "sec-fetch-site": "same-origin" })).status).toBe(403);
  });

  it("a wrong owner secret next to a valid session never falls back to the cookie", async () => {
    setup();
    const cookie = `${SESSION_COOKIE}=${await cookieValue()}`;
    expect((await call({ "x-owner-secret": "wrong-secret-wrong-secret", cookie, ...SAME })).status).toBe(401);
  });

  it("bad bodies on the session path are 400 with no-store, minting nothing", async () => {
    setup();
    const next = vi.spyOn(pairCodes, "next");
    const cookie = `${SESSION_COOKIE}=${await cookieValue()}`;
    for (const body of [{ label: "x".repeat(65) }, { label: 42 }]) {
      const r = await call({ cookie, ...SAME }, body);
      expect(r.status).toBe(400);
      expect(r.cache).toBe("no-store");
    }
    const raw = new NextRequest(new URL("/api/devices/pair-code", "http://localhost:3000"), { method: "POST", headers: { cookie, ...SAME, "content-type": "application/json" }, body: "{not json" });
    const res = await pairCode(raw, NO_PARAMS);
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(next).not.toHaveBeenCalled();
  });

  it("the session path works with OWNER_SECRET unset", async () => {
    setup();
    delete process.env.OWNER_SECRET;
    const cookie = `${SESSION_COOKIE}=${await cookieValue()}`;
    expect((await call({ cookie, ...SAME })).status).toBe(200);
  });
});

describe("middleware: the cookie reaches exactly /api/devices/pair-code", () => {
  it.each(["/api/devices/pair-code/", "/api/devices/pair-codes", "/api/devices/pair-code/x", "/api/invites", "/api/devices"])("%s with only a cookie → 401 at the edge", async (path) => {
    setup();
    const cookie = `${SESSION_COOKIE}=${await cookieValue()}`;
    const gate = await middleware(request({ cookie, ...SAME }, undefined, path));
    expect(gate.headers.has("x-middleware-next")).toBe(false);
    expect(gate.status).toBe(401);
  });
});

describe("createPairCode (browser helper)", () => {
  function fakeFetch(status: number, body: unknown): FetchLike & { calls: { path: string; init: RequestInit }[] } {
    const calls: { path: string; init: RequestInit }[] = [];
    const fn = (async (path: string, init: RequestInit) => {
      calls.push({ path, init });
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
    }) as FetchLike & { calls: typeof calls };
    fn.calls = calls;
    return fn;
  }

  it("posts the trimmed label same-origin and returns the code", async () => {
    const f = fakeFetch(200, { code: "123456", expiresAt: "2026-12-22T10:10:00.000Z", ttlSeconds: 600 });
    expect(await createPairCode("  Galaxy Watch  ", f)).toEqual({ ok: true, code: "123456", expiresAt: "2026-12-22T10:10:00.000Z", label: "Galaxy Watch" });
    expect(f.calls[0]!.path).toBe("/api/devices/pair-code");
    expect(f.calls[0]!.init).toMatchObject({ method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error" });
    expect(JSON.parse(f.calls[0]!.init.body as string)).toEqual({ label: "Galaxy Watch" });
  });

  it("sends {} for a blank label and caps it at 64 characters", async () => {
    const f = fakeFetch(200, { code: "123456", expiresAt: "2026-12-22T10:10:00.000Z" });
    expect(await createPairCode("   ", f)).toEqual({ ok: true, code: "123456", expiresAt: "2026-12-22T10:10:00.000Z" });
    expect(JSON.parse(f.calls[0]!.init.body as string)).toEqual({});
    await createPairCode("x".repeat(100), f);
    expect((JSON.parse(f.calls[1]!.init.body as string) as { label: string }).label).toHaveLength(64);
  });

  it("maps 401 to the sign-in message, 403 to the browser-check message, and bad replies to a generic failure", async () => {
    expect(await createPairCode("", fakeFetch(401, { error: "x", code: "unauthorized" }))).toEqual({ ok: false, error: SESSION_EXPIRED });
    const cross = await createPairCode("", fakeFetch(403, { error: "x", code: "cross_site" }));
    expect(cross.ok).toBe(false);
    expect(!cross.ok && cross.error).toMatch(/browser check/);
    for (const f of [fakeFetch(200, { code: "12345", expiresAt: "2026-12-22T10:10:00.000Z" }), fakeFetch(200, { code: "123456" }), fakeFetch(200, "not json"), fakeFetch(500, {}), fakeFetch(503, { code: "not_configured" })]) {
      const r = await createPairCode("", f);
      expect(r).toEqual({ ok: false, error: expect.stringMatching(/Couldn't create a pairing code/) });
    }
  });

  it("a network failure says so", async () => {
    const r = await createPairCode("", (async () => {
      throw new TypeError("offline");
    }) as FetchLike);
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/Couldn't reach SideKiqq/) });
  });
});
