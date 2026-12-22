import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { setDeps } from "@/lib/deps";
import { makeDeps } from "./fakes";
import { LEGACY_SESSION_COOKIE, newSessionId, SESSION_COOKIE, sessionCookieOptions, sessionIdFromToken, signSessionId, verifySession, sessionSecretFromEnv } from "@/lib/dashboard/session";
import { signedOnly } from "./session-helpers";
import { safeNextPath, isDashboardPath } from "@/lib/dashboard/guard";
import { middleware, config as middlewareConfig } from "@/middleware";
import { draftFingerprint } from "@/lib/confirmation";
import { approveDraft, completeCommitment, discardDraft } from "@/lib/dashboard/browser-api";
import { sessionFetch } from "./session-fetch";

const SECRET = "test-session-secret-0123456789abcdef";

// ----------------------------------------------------------------------------- session

describe("dashboard session cookie (v2 token)", () => {
  it("signs v2.<id>.<sig> and verifies only the signature (the record is the session)", async () => {
    const id = newSessionId();
    expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const value = await signSessionId(SECRET, id);
    expect(value).toMatch(/^v2\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/);
    expect(await sessionIdFromToken(value, SECRET)).toBe(id);
    expect(await verifySession(value, SECRET)).toBe(true);
    expect(newSessionId()).not.toBe(id);
  });

  it("rejects a different secret", async () => {
    const value = await signedOnly(SECRET);
    expect(await verifySession(value, `${SECRET}x`)).toBe(false);
    expect(await verifySession(value, null)).toBe(false);
  });

  it("rejects tampering with the id or signature, and v1 tokens", async () => {
    const value = await signedOnly(SECRET);
    const [v, id, sig] = value.split(".") as [string, string, string];
    const other = newSessionId();
    expect(await verifySession([v, other, sig].join("."), SECRET)).toBe(false);
    const flipped = sig.slice(0, -2) + (sig.endsWith("AA") ? "BB" : "AA");
    expect(await verifySession([v, id, flipped].join("."), SECRET)).toBe(false);
    expect(await verifySession(["v1", id, sig].join("."), SECRET)).toBe(false);
    // A well-formed v1 cookie from before this release is refused outright.
    expect(await verifySession(`v1.${Math.floor(Date.now() / 1000) + 3600}.${"A".repeat(22)}.${sig}`, SECRET)).toBe(false);
  });

  it("rejects garbage without throwing", async () => {
    for (const bad of ["", "x", "a.b.c", "v2.1.2", "v2.n.s.x", `v2.${"A".repeat(43)}.!!!`, "v2." + "9".repeat(300), undefined, null]) {
      expect(await verifySession(bad as string, SECRET)).toBe(false);
    }
  });

  it("requires a long SESSION_SECRET and a well-formed id", async () => {
    await expect(signSessionId("short", newSessionId())).rejects.toThrow(/SESSION_SECRET/);
    await expect(signSessionId(SECRET, "short")).rejects.toThrow(/session id/);
    expect(sessionSecretFromEnv({ SESSION_SECRET: "short" })).toBeNull();
    expect(sessionSecretFromEnv({})).toBeNull();
    expect(sessionSecretFromEnv({ SESSION_SECRET: SECRET })).toBe(SECRET);
  });

  it("cookie is __Host-: httpOnly, Secure, SameSite=Strict, Path=/", () => {
    expect(SESSION_COOKIE).toBe("__Host-skq_session");
    expect(LEGACY_SESSION_COOKIE).toBe("skq_session");
    const o = sessionCookieOptions(new Date());
    expect(o).toMatchObject({ httpOnly: true, secure: true, sameSite: "strict", path: "/" });
    expect(o).not.toHaveProperty("domain");
  });
});

// ----------------------------------------------------------------------------- middleware

describe("dashboard middleware protection", () => {
  beforeEach(() => {
    process.env.SESSION_SECRET = SECRET;
  });
  afterEach(() => {
    delete process.env.SESSION_SECRET;
  });

  function get(path: string, cookie?: string, method = "GET") {
    const headers = new Headers();
    if (cookie) headers.set("cookie", `${SESSION_COOKIE}=${cookie}`);
    return new NextRequest(new URL(path, "https://brain.example"), { method, headers });
  }

  it("matches dashboard pages and keeps protecting the API", () => {
    expect(middlewareConfig.matcher).toEqual(expect.arrayContaining(["/api/:path*", "/dashboard/:path*"]));
    expect(isDashboardPath("/dashboard")).toBe(true);
    expect(isDashboardPath("/dashboard/drafts/drf_1")).toBe(true);
    expect(isDashboardPath("/dashboards")).toBe(false);
    expect(isDashboardPath("/login")).toBe(false);
  });

  it("redirects to /login without a session, keeping the destination", async () => {
    const res = await middleware(get("/dashboard/drafts?x=1"));
    expect(res.status).toBe(303);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.pathname).toBe("/login");
    expect(loc.searchParams.get("next")).toBe("/dashboard/drafts?x=1");
  });

  it("redirects with a forged or expired cookie and clears it", async () => {
    const forged = await signedOnly("another-secret-that-is-long-enough-0000");
    const res = await middleware(get("/dashboard", forged));
    expect(res.status).toBe(303);
    expect(res.headers.get("set-cookie")).toMatch(new RegExp(`${SESSION_COOKIE}=;`));
    // __Host- cookies are only cleared by a Set-Cookie that is Secure with Path=/.
    expect(res.headers.get("set-cookie")).toMatch(/Secure/i);
    expect(res.headers.get("set-cookie")).toMatch(/Path=\//);
  });

  it("returns 401 (not a redirect) for unauthenticated server-action POSTs", async () => {
    const res = await middleware(get("/dashboard/drafts/drf_1", undefined, "POST"));
    expect(res.status).toBe(401);
  });

  it("lets a valid session through with no-store caching", async () => {
    const t = { value: await signedOnly(SECRET) };
    const res = await middleware(get("/dashboard/commitments", t.value));
    expect(res.headers.get("x-middleware-next")).toBe("1");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("refuses every session when SESSION_SECRET is unset", async () => {
    const t = { value: await signedOnly(SECRET) };
    delete process.env.SESSION_SECRET;
    expect((await middleware(get("/dashboard", t.value))).status).toBe(303);
  });

  it("a session cookie does not authenticate device-only routes", async () => {
    const t = { value: await signedOnly(SECRET) };
    const res = await middleware(get("/api/followups", t.value));
    expect(res.status).toBe(401);
  });

  it("post-login redirect only goes to dashboard paths", () => {
    expect(safeNextPath("/dashboard/drafts?x=1")).toBe("/dashboard/drafts?x=1");
    for (const bad of ["https://evil.example/dashboard", "//evil.example/dashboard", "/\\evil.example", "/api/drafts", "/login", "", null, "javascript:alert(1)"]) {
      expect(safeNextPath(bad)).toBe("/dashboard");
    }
  });
});

// ----------------------------------------------------------------------------- login (cookies mocked)

const jar = new Map<string, { value: string; options?: unknown }>();
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) => (jar.has(n) ? { name: n, value: jar.get(n)!.value } : undefined),
    set: (n: string, value: string, options?: unknown) => jar.set(n, { value, options }),
    delete: (n: string) => jar.delete(n),
  }),
  headers: async () => new Headers(),
}));

describe("owner login", () => {
  beforeEach(() => {
    jar.clear();
    process.env.SESSION_SECRET = SECRET;
  });
  afterEach(() => {
    delete process.env.SESSION_SECRET;
  });

  it("sets a verifiable session cookie for the right owner secret only", async () => {
    const { loginWithOwnerSecret, hasOwnerSession, logout } = await import("@/lib/dashboard/owner");
    const deps = makeDeps();
    setDeps(deps);
    expect(await loginWithOwnerSecret(deps, "wrong-secret-wrong-secret", "1.2.3.4")).toMatchObject({ ok: false });
    expect(jar.has(SESSION_COOKIE)).toBe(false);
    expect(await loginWithOwnerSecret(deps, process.env.OWNER_SECRET!, "1.2.3.4")).toEqual({ ok: true });
    const c = jar.get(SESSION_COOKIE)!;
    expect(c.options).toMatchObject({ httpOnly: true, secure: true, sameSite: "strict" });
    expect(await verifySession(c.value, SECRET)).toBe(true);
    expect(await hasOwnerSession()).toBe(true);
    await logout();
    expect(await hasOwnerSession()).toBe(false);
  });

  it("is disabled without SESSION_SECRET", async () => {
    const { loginWithOwnerSecret } = await import("@/lib/dashboard/owner");
    delete process.env.SESSION_SECRET;
    const r = await loginWithOwnerSecret(makeDeps(), process.env.OWNER_SECRET!, "1.2.3.4");
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/SESSION_SECRET/) });
    expect(jar.size).toBe(0);
  });

  it("rate-limits attempts per IP, even with the right secret", async () => {
    const { loginWithOwnerSecret, LOGIN_MAX_ATTEMPTS } = await import("@/lib/dashboard/owner");
    const deps = makeDeps();
    for (let i = 0; i < LOGIN_MAX_ATTEMPTS; i++) await loginWithOwnerSecret(deps, "nope-nope-nope-nope", "9.9.9.9");
    const r = await loginWithOwnerSecret(deps, process.env.OWNER_SECRET!, "9.9.9.9");
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/Too many/) });
    expect(jar.has(SESSION_COOKIE)).toBe(false);
    expect(await loginWithOwnerSecret(deps, process.env.OWNER_SECRET!, "8.8.8.8")).toEqual({ ok: true });
  });
});

// ----------------------------------------------------------------------------- approve requires confirmation

describe("dashboard approve requires explicit confirmation", () => {
  const key = randomBytes(32);
  beforeEach(() => {
    process.env.SESSION_SECRET = SECRET;
    process.env.TOKEN_ENCRYPTION_KEY = key.toString("base64");
  });
  afterEach(() => {
    delete process.env.SESSION_SECRET;
    delete process.env.TOKEN_ENCRYPTION_KEY;
  });

  async function setup() {
    const deps = makeDeps();
    setDeps(deps); // the existing route handlers resolve deps via getDeps()
    const g = await deps.ws.createDraft({ to: ["dana@acme.com"], subject: "Proposal", body: "Hi Dana, attached." });
    const fu = await deps.repos.followups.upsert({ person: "Dana", client: "ACME", reason: "waiting", importance: "HIGH" });
    const d = await deps.repos.drafts.create({ providerDraftId: g.gmailDraftId, to: ["dana@acme.com"], subject: "Proposal", body: "Hi Dana, attached.", client: "ACME", followupId: fu.followUp.id });
    return { deps, d, fu, f: await sessionFetch() };
  }

  it("fingerprint covers recipients, cc, subject and body", async () => {
    const { d } = await setup();
    const fp = draftFingerprint(d);
    expect(draftFingerprint({ ...d, to: ["eve@evil.example"] })).not.toBe(fp);
    expect(draftFingerprint({ ...d, cc: ["x@y.z"] })).not.toBe(fp);
    expect(draftFingerprint({ ...d, subject: "Other" })).not.toBe(fp);
    expect(draftFingerprint({ ...d, body: "Other" })).not.toBe(fp);
  });

  it("never sends without a matching confirmation", async () => {
    const { deps, d, f } = await setup();
    // Malformed confirmations never leave the browser.
    expect(await approveDraft(d.id, "", f)).toMatchObject({ ok: false });
    expect(await approveDraft(d.id, "stale", f)).toMatchObject({ ok: false });
    expect(f.calls).toHaveLength(0);
    // A well-formed but wrong fingerprint reaches the route, which refuses (409 changed).
    expect(await approveDraft(d.id, "0".repeat(64), f)).toMatchObject({ ok: false, error: expect.stringMatching(/changed after you opened it/) });
    expect(deps.sender.sendDraft).not.toHaveBeenCalled();
    expect((await deps.repos.drafts.get(d.id))?.status).toBe("pending");
  });

  it("sends exactly once through the approve route after confirmation", async () => {
    const { deps, d, fu, f } = await setup();
    expect(await approveDraft(d.id, draftFingerprint(d), f)).toEqual({ ok: true });
    expect(deps.sender.sendDraft).toHaveBeenCalledExactlyOnceWith(d.providerDraftId);
    expect((await deps.repos.drafts.get(d.id))?.status).toBe("sent");
    expect((await deps.repos.followups.get(fu.followUp.id))?.resolved).toBe(true);
    // Replaying the same confirmation is refused.
    expect(await approveDraft(d.id, draftFingerprint(d), f)).toMatchObject({ ok: false, error: expect.stringMatching(/no longer pending/) });
    expect(deps.sender.sendDraft).toHaveBeenCalledOnce();
  });

  it("surfaces the route's 410 when the Gmail draft is gone, without sending", async () => {
    const { deps, d, f } = await setup();
    deps.ws.drafts.clear();
    const r = await approveDraft(d.id, draftFingerprint(d), f);
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/deleted/) });
    expect(deps.sender.sendDraft).not.toHaveBeenCalled();
  });

  it("discard and complete go through the existing routes and never send", async () => {
    const { deps, d, f } = await setup();
    expect(await discardDraft(d.id, f)).toEqual({ ok: true });
    expect((await deps.repos.drafts.get(d.id))?.status).toBe("discarded");
    const { commitment } = await deps.repos.commitments.add({ who: "Stimmel", what: "Send pricing", source: { kind: "voice" }, confidence: "CONFIRMED" });
    expect(await completeCommitment(commitment.id, f)).toEqual({ ok: true });
    expect((await deps.repos.commitments.get(commitment.id))?.status).toBe("done");
    expect(await completeCommitment("cmt_missing", f)).toMatchObject({ ok: false });
    expect(deps.sender.sendDraft).not.toHaveBeenCalled();
  });
});
