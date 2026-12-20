import { NextRequest } from "next/server";
import { SESSION_COOKIE } from "@/lib/dashboard/session";
import { getDeps } from "@/lib/deps";
import { signSession } from "./session-helpers";
import type { FetchLike } from "@/lib/dashboard/browser-api";
import { POST as approve } from "@/app/api/drafts/[id]/approve/route";
import { POST as discard } from "@/app/api/drafts/[id]/discard/route";
import { POST as complete } from "@/app/api/commitments/[id]/complete/route";
import { POST as ask } from "@/app/api/ask/route";
import { POST as transcribe } from "@/app/api/transcribe/route";
import { POST as speak } from "@/app/api/speak/route";
import { POST as registerPost, DELETE as registerDelete } from "@/app/api/devices/register/route";
import { GET as alerts } from "@/app/api/alerts/route";
import { middleware } from "@/middleware";

/**
 * A `fetch` that behaves like the signed-in dashboard browser: same-origin, the session cookie
 * attached, the middleware run first, then the real route handler. Needs SESSION_SECRET and
 * TOKEN_ENCRYPTION_KEY in the env and `setDeps(deps)`.
 */
export type SessionFetch = FetchLike & { calls: { path: string; init: RequestInit }[] };

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

const ROUTES: [RegExp, Handler][] = [
  [/^\/api\/drafts\/([^/]+)\/approve$/, approve as Handler],
  [/^\/api\/drafts\/([^/]+)\/discard$/, discard as Handler],
  [/^\/api\/commitments\/([^/]+)\/complete$/, complete as Handler],
  [/^\/api\/(ask)$/, ask as unknown as Handler],
  [/^\/api\/(transcribe)$/, transcribe as unknown as Handler],
  [/^\/api\/(speak)$/, speak as unknown as Handler],
];
const REGISTER = /^\/api\/devices\/register$/;
const ALERTS = /^\/api\/alerts$/;

export async function sessionFetch(opts: { secret?: string; headers?: Record<string, string> } = {}): Promise<SessionFetch> {
  // Issued on the first request, into whatever store setDeps() holds by then.
  let cookie: string | null = null;
  const calls: SessionFetch["calls"] = [];
  const fn = (async (path: string, init: RequestInit) => {
    calls.push({ path, init });
    cookie ??= `${SESSION_COOKIE}=${(await signSession(getDeps(), opts.secret ?? process.env.SESSION_SECRET!)).value}`;
    const headers = new Headers(init.headers);
    headers.set("cookie", cookie);
    headers.set("origin", "http://localhost:3000");
    headers.set("sec-fetch-site", "same-origin");
    for (const [k, v] of Object.entries(opts.headers ?? {})) headers.set(k, v);
    const req = new NextRequest(new URL(path, "http://localhost:3000"), { method: init.method, headers, ...(init.body != null ? { body: init.body } : {}) });
    const gate = await middleware(req);
    if (!gate.headers.has("x-middleware-next")) return gate;
    if (REGISTER.test(new URL(path, "http://localhost:3000").pathname)) {
      const h = init.method === "DELETE" ? registerDelete : init.method === "POST" ? registerPost : null;
      if (!h) return new Response(JSON.stringify({ error: "method not allowed" }), { status: 405 });
      return (h as unknown as Handler)(req, { params: Promise.resolve({}) });
    }
    if (ALERTS.test(new URL(path, "http://localhost:3000").pathname)) {
      if ((init.method ?? "GET") !== "GET") return new Response(JSON.stringify({ error: "method not allowed" }), { status: 405 });
      return (alerts as unknown as Handler)(req, { params: Promise.resolve({}) });
    }
    for (const [re, handler] of ROUTES) {
      const m = re.exec(new URL(path, "http://localhost:3000").pathname);
      if (m) return handler(req, { params: Promise.resolve(/^\/api\/(ask|transcribe|speak)$/.test(m[0]) ? ({} as Record<string, string>) : { id: decodeURIComponent(m[1]!) }) });
    }
    return new Response(JSON.stringify({ error: "no route" }), { status: 404 });
  }) as SessionFetch;
  fn.calls = calls;
  return fn;
}
