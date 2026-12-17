import { afterEach, describe, expect, it, vi } from "vitest";
import { setDeps } from "@/lib/deps";
import { sha256 } from "@/lib/crypto";
import { globalKey } from "@/lib/platform/keys";
import {
  formatInviteCode,
  INVITE_ALPHABET,
  inviteCodes,
  InviteIndex,
  normalizeInviteCode,
  resetSignupModeWarning,
  signupMode,
} from "@/lib/platform/invites";
import { DELETE as revokeInvite, POST as issueInvite } from "@/app/api/invites/route";
import { middleware } from "@/middleware";
import { makeDeps, NO_PARAMS, req } from "./fakes";

/**
 * Accounts A3, invite codes (docs/WEBAPP.md §3.1, §3.3): single-use, hashed, TTL'd codes in
 * `g:invite`, minted and revoked by the owner only. Sign-up (a later slice) consumes them.
 */

const OWNER_SECRET = "test-owner-secret-0123456789";

afterEach(() => {
  delete process.env.OWNER_SECRET;
  delete process.env.SIGNUP_MODE;
  vi.restoreAllMocks();
});

const inviteKey = (normalized: string) => globalKey("invite", sha256(normalized));
const DAY = 24 * 60 * 60;

describe("normalizeInviteCode / formatInviteCode", () => {
  it("accepts the display form, lower case, spaces, and Crockford look-alikes", () => {
    expect(normalizeInviteCode("ABCD-EFGH-JK12")).toBe("ABCDEFGHJK12");
    expect(normalizeInviteCode("  abcd efgh jk12 ")).toBe("ABCDEFGHJK12");
    expect(normalizeInviteCode("O0IL-0000-0000")).toBe("001100000000");
    expect(formatInviteCode("ABCDEFGHJK12")).toBe("ABCD-EFGH-JK12");
  });

  it("refuses wrong lengths, U, other symbols, non-strings and overlong input", () => {
    expect(normalizeInviteCode("ABCD-EFGH-JK1")).toBeNull();
    expect(normalizeInviteCode("ABCD-EFGH-JK123")).toBeNull();
    expect(normalizeInviteCode("ABCD-EFGH-JKU2")).toBeNull();
    expect(normalizeInviteCode("ABCD_EFGH_JK12")).toBeNull();
    expect(normalizeInviteCode("ABCD.EFGH.JK12")).toBeNull();
    expect(normalizeInviteCode(123456789012)).toBeNull();
    expect(normalizeInviteCode(null)).toBeNull();
    expect(normalizeInviteCode(`${"-".repeat(60)}ABCDEFGHJK12`)).toBeNull();
  });

  it("generated codes use only the alphabet and the full length", () => {
    for (let i = 0; i < 50; i++) {
      const c = inviteCodes.next();
      expect(c).toHaveLength(12);
      for (const ch of c) expect(INVITE_ALPHABET).toContain(ch);
    }
  });
});

describe("signupMode", () => {
  it("is invite unless SIGNUP_MODE is exactly open (any case); a typo fails closed", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(signupMode({})).toBe("invite");
    expect(signupMode({ SIGNUP_MODE: "" })).toBe("invite");
    expect(signupMode({ SIGNUP_MODE: "invite" })).toBe("invite");
    expect(signupMode({ SIGNUP_MODE: " OPEN " })).toBe("open");
    expect(err).not.toHaveBeenCalled();
    resetSignupModeWarning();
    expect(signupMode({ SIGNUP_MODE: "opne" })).toBe("invite");
    expect(signupMode({ SIGNUP_MODE: "opne" })).toBe("invite");
    expect(err).toHaveBeenCalledOnce(); // logged once per process, not per call
  });
});

describe("InviteIndex", () => {
  it("stores only the hash with createdAt/expiresAt/note and a TTL; the code never appears in a key or value", async () => {
    const deps = makeDeps();
    const index = new InviteIndex(deps.kv, deps.clock);
    const { code, expiresAt, ttlSeconds } = await index.issue({ note: " beta group ", ttlDays: 3 });
    expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(ttlSeconds).toBe(3 * DAY);
    expect(expiresAt).toBe(new Date(deps.clock().getTime() + 3 * DAY * 1000).toISOString());
    const normalized = normalizeInviteCode(code)!;
    const stored = JSON.parse((await deps.kv.get(inviteKey(normalized)))!);
    expect(stored).toEqual({ createdAt: deps.clock().toISOString(), expiresAt, note: "beta group" });
    for (const k of deps.kv.keys()) {
      expect(k).not.toContain(normalized);
      expect((await deps.kv.get(k)) ?? "").not.toContain(normalized);
    }
  });

  it("defaults to 7 days, clamps ttlDays to 1..30, and stores a blank note as null", async () => {
    const deps = makeDeps();
    const index = new InviteIndex(deps.kv, deps.clock);
    expect((await index.issue()).ttlSeconds).toBe(7 * DAY);
    expect((await index.issue({ ttlDays: 0 })).ttlSeconds).toBe(DAY);
    expect((await index.issue({ ttlDays: 99 })).ttlSeconds).toBe(30 * DAY);
    const { code } = await index.issue({ note: "   " });
    expect(JSON.parse((await deps.kv.get(inviteKey(normalizeInviteCode(code)!)))!).note).toBeNull();
    await expect(index.issue({ note: "x".repeat(65) })).rejects.toThrow();
  });

  it("is single use, whatever form the code is typed in", async () => {
    const deps = makeDeps();
    const index = new InviteIndex(deps.kv, deps.clock);
    const { code } = await index.issue({ note: "n" });
    const typed = code.toLowerCase().replace(/-/g, " ");
    expect(await index.isLive(typed)).toBe(true);
    expect(await index.isLive(typed)).toBe(true); // isLive doesn't use it up
    expect(await index.consume(typed)).toMatchObject({ note: "n" });
    expect(await index.consume(code)).toBeNull();
    expect(await index.isLive(code)).toBe(false);
  });

  it("the KV entry itself expires with the TTL", async () => {
    const deps = makeDeps();
    const index = new InviteIndex(deps.kv, deps.clock);
    const { code } = await index.issue({ ttlDays: 1 });
    const key = inviteKey(normalizeInviteCode(code)!);
    deps.setNow(new Date(deps.clock().getTime() + DAY * 1000 - 1000));
    expect(await deps.kv.get(key)).not.toBeNull();
    deps.setNow(new Date(deps.clock().getTime() + 2000));
    expect(await deps.kv.get(key)).toBeNull();
  });

  it("an expired code admits nobody, even if the KV TTL didn't remove it", async () => {
    const deps = makeDeps();
    const index = new InviteIndex(deps.kv, deps.clock);
    const { code } = await index.issue({ ttlDays: 1 });
    const key = inviteKey(normalizeInviteCode(code)!);
    const raw = (await deps.kv.get(key))!;
    deps.setNow(new Date(deps.clock().getTime() + DAY * 1000 + 1000));
    await deps.kv.set(key, raw); // as if the TTL were lost
    expect(await index.isLive(code)).toBe(false);
    expect(await index.consume(code)).toBeNull();
    expect(await deps.kv.get(key)).toBeNull(); // still destroyed
  });

  it("an unreadable entry admits nobody, is logged, and is destroyed on consume", async () => {
    const deps = makeDeps();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const index = new InviteIndex(deps.kv, deps.clock);
    for (const bad of ["not json", JSON.stringify({ createdAt: "x" }), JSON.stringify({ createdAt: deps.clock().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z", note: 5 })]) {
      const key = inviteKey("ABCDEFGHJK12");
      await deps.kv.set(key, bad);
      expect(await index.isLive("ABCD-EFGH-JK12")).toBe(false);
      expect(await index.consume("ABCD-EFGH-JK12")).toBeNull();
      expect(await deps.kv.get(key)).toBeNull();
    }
    expect(err).toHaveBeenCalled();
    expect(String(err.mock.calls[0]![0])).not.toContain("ABCD");
  });

  it("retries a clash with SET NX and gives up after five", async () => {
    const deps = makeDeps();
    const index = new InviteIndex(deps.kv, deps.clock);
    const spy = vi.spyOn(inviteCodes, "next").mockReturnValueOnce("AAAAAAAAAAAA");
    const first = await index.issue();
    expect(first.code).toBe("AAAA-AAAA-AAAA");
    spy.mockReturnValueOnce("AAAAAAAAAAAA").mockReturnValueOnce("BBBBBBBBBBBB");
    expect((await index.issue()).code).toBe("BBBB-BBBB-BBBB");
    spy.mockReturnValue("AAAAAAAAAAAA");
    await expect(index.issue()).rejects.toThrow(/unique invite/);
    // the clash never overwrote the first code's entry
    expect(await index.consume(first.code)).not.toBeNull();
  });

  it("revoke deletes a live code once; malformed codes are a no-op", async () => {
    const deps = makeDeps();
    const index = new InviteIndex(deps.kv, deps.clock);
    const { code } = await index.issue();
    expect(await index.revoke("nope")).toBe(false);
    expect(await index.revoke(code)).toBe(true);
    expect(await index.revoke(code)).toBe(false);
    expect(await index.consume(code)).toBeNull();
  });

  it("counts redeem attempts per hashed IP in a global rate-limit key", async () => {
    const deps = makeDeps();
    const index = new InviteIndex(deps.kv, deps.clock);
    expect(await index.recordAttempt("9.9.9.9")).toBe(1);
    expect(await index.recordAttempt("9.9.9.9")).toBe(2);
    expect(await index.recordAttempt("8.8.8.8")).toBe(1);
    expect(deps.kv.keys()).toContain(globalKey("rl", "invite", sha256("9.9.9.9")));
    expect(deps.kv.keys().some((k) => k.includes("9.9.9.9"))).toBe(false);
  });
});

describe("POST/DELETE /api/invites", () => {
  function setup() {
    const deps = makeDeps();
    setDeps(deps);
    process.env.OWNER_SECRET = OWNER_SECRET;
    return deps;
  }
  const owner = { "x-owner-secret": OWNER_SECRET };

  it("the owner mints an invite (empty body = defaults) and gets the sign-up mode", async () => {
    setup();
    const res = await issueInvite(req("POST", "/api/invites", { headers: owner }), NO_PARAMS);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ttlSeconds: 7 * DAY, signupMode: "invite" });
    expect(normalizeInviteCode(body.code)).not.toBeNull();
    process.env.SIGNUP_MODE = "open";
    const res2 = await issueInvite(req("POST", "/api/invites", { headers: owner, body: { note: "beta", ttlDays: 2 } }), NO_PARAMS);
    expect(await res2.json()).toMatchObject({ ttlSeconds: 2 * DAY, signupMode: "open" });
  });

  it("refuses bad bodies: unknown fields, out-of-range ttl, long note, invalid JSON", async () => {
    setup();
    for (const body of [{ ttlDays: 31 }, { ttlDays: 0 }, { ttlDays: 1.5 }, { note: "x".repeat(65) }, { tenantId: "t_x" }]) {
      const res = await issueInvite(req("POST", "/api/invites", { headers: owner, body }), NO_PARAMS);
      expect(res.status).toBe(400);
    }
    const bad = await issueInvite(req("POST", "/api/invites", { headers: owner, raw: "{" }), NO_PARAMS);
    expect(bad.status).toBe(400);
  });

  it("needs the owner secret: no auth, a wrong secret, a device token or a session cookie alone get 401", async () => {
    const deps = setup();
    expect((await issueInvite(req("POST", "/api/invites"), NO_PARAMS)).status).toBe(401);
    expect((await issueInvite(req("POST", "/api/invites", { headers: { "x-owner-secret": "wrong-secret-0123456789xx" } }), NO_PARAMS)).status).toBe(401);
    const { token } = await deps.repos.devices.create("phone");
    expect((await issueInvite(req("POST", "/api/invites", { token }), NO_PARAMS)).status).toBe(401);
    expect((await issueInvite(req("POST", "/api/invites", { headers: { cookie: "skq_session=v1.1.abc.def" } }), NO_PARAMS)).status).toBe(401);
    expect((await revokeInvite(req("DELETE", "/api/invites", { token, body: { code: "AAAA-AAAA-AAAA" } }), NO_PARAMS)).status).toBe(401);
    expect(deps.kv.keys().some((k) => k.includes(":g:invite:"))).toBe(false);
  });

  it("the owner revokes an invite; repeatable; a missing code is 400", async () => {
    setup();
    const { code } = await (await issueInvite(req("POST", "/api/invites", { headers: owner }), NO_PARAMS)).json();
    const r1 = await revokeInvite(req("DELETE", "/api/invites", { headers: owner, body: { code } }), NO_PARAMS);
    expect(await r1.json()).toEqual({ revoked: true });
    const r2 = await revokeInvite(req("DELETE", "/api/invites", { headers: owner, body: { code } }), NO_PARAMS);
    expect(await r2.json()).toEqual({ revoked: false });
    expect((await revokeInvite(req("DELETE", "/api/invites", { headers: owner }), NO_PARAMS)).status).toBe(400);
  });

  it("DELETE: a malformed code is 400 invalid_code, not revoked:false; bad JSON is 400", async () => {
    setup();
    for (const code of ["AAAA-AAAA-AAA", "AAAA-AAAA-AAAU", "AAAA_AAAA_AAAA"]) {
      const res = await revokeInvite(req("DELETE", "/api/invites", { headers: owner, body: { code } }), NO_PARAMS);
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("invalid_code");
    }
    expect((await revokeInvite(req("DELETE", "/api/invites", { headers: owner, raw: "{" }), NO_PARAMS)).status).toBe(400);
  });

  it("a null or array body is 400; an oversized body is 413 and mints nothing", async () => {
    const deps = setup();
    for (const raw of ["null", "[]"]) {
      expect((await issueInvite(req("POST", "/api/invites", { headers: owner, raw }), NO_PARAMS)).status).toBe(400);
    }
    const big = JSON.stringify({ note: "x".repeat(5000) });
    expect((await issueInvite(req("POST", "/api/invites", { headers: owner, raw: big }), NO_PARAMS)).status).toBe(413);
    expect((await issueInvite(req("POST", "/api/invites", { headers: { ...owner, "content-length": "99999" }, raw: "{}" }), NO_PARAMS)).status).toBe(413);
    expect(deps.kv.keys().some((k) => k.includes(":g:invite:"))).toBe(false);
  });

  it("middleware: a session cookie alone doesn't reach /api/invites; the owner header does", async () => {
    const cookieOnly = await middleware(req("POST", "/api/invites", { headers: { cookie: "skq_session=v1.1.abc.def" } }));
    expect(cookieOnly.status).toBe(401);
    const withSecret = await middleware(req("POST", "/api/invites", { headers: owner }));
    expect(withSecret.status).toBe(200);
    expect(withSecret.headers.get("cache-control")).toBe("no-store");
  });
});
