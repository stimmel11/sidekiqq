import { randomBytes } from "node:crypto";
import { vi } from "vitest";
import { NextRequest } from "next/server";
import type Anthropic from "@anthropic-ai/sdk";
import type { KV } from "@/lib/kv";
import type { DeviceKind } from "@/lib/models";
import { createRepos } from "@/lib/repos";
import type { Deps } from "@/lib/deps";
import { ConnectorRequestQueue } from "@/lib/platform/connector-requests";
import { TenantRegistry } from "@/lib/platform/tenants";
import { GoogleTokenStore } from "@/lib/google/auth";
import { ConnectionStore } from "@/lib/connectors/store";
import type { CalendarEvent, DraftInput, EmailMessage, Workspace } from "@/lib/google/workspace";
import type { CalendarInviter, InviteEvent, MailSender } from "@/lib/connectors/google/send";
import { GoogleConnector, type ContactsLookup } from "@/lib/connectors/google";
import { ZoomConnector } from "@/lib/connectors/zoom";
import type { ZoomRooms } from "@/lib/connectors/zoom/meetings";
import type { ZoomAuth } from "@/lib/connectors/zoom/auth";
import { OutlookConnector, type OutlookMailReader } from "@/lib/connectors/outlook";
import { OutlookNotConnectedError, type MicrosoftAuth } from "@/lib/connectors/outlook/auth";
import { KrogerConnector } from "@/lib/connectors/kroger";
import type { KrogerAuth } from "@/lib/connectors/kroger/auth";
import { KrogerGrocery, type KrogerApi } from "@/lib/kroger/grocery";
import { KvSearchedProducts } from "@/lib/kroger/searched";
import type { In, VideoRoom } from "@/lib/connectors/capabilities";
import type { ContactLookup, ContactQuery } from "@/lib/google/contacts";
import { buildSenders } from "@/lib/connectors/senders";
import { invokeCapability } from "@/lib/connectors/invoke";
import type { CreateParams, LLM } from "@/lib/assistant/llm";
import type { PushMessage, PushSender } from "@/lib/push";
import type { WebPushOptions, WebPushOutcome, WebPushSender } from "@/lib/push/webpush";
import { ProfileStore } from "@/lib/profile";
import { AlertSettingsStore } from "@/lib/push/alert-settings";
import { WebPushStore } from "@/lib/push/webpush-store";
import type { WebPushSubscription } from "@/lib/models";
import type { Transcriber } from "@/lib/transcribe";
import type { SpeechSynthesizer } from "@/lib/tts";
import { pcm16ToWav } from "@/lib/tts";

/** In-memory Redis stand-in honouring TTL, NX and GETDEL semantics. */
export class MemoryKV implements KV {
  private strings = new Map<string, { v: string; exp?: number }>();
  private hashes = new Map<string, Map<string, string>>();
  constructor(private readonly now: () => number = () => Date.now()) {}

  private live(key: string) {
    const e = this.strings.get(key);
    if (e && e.exp !== undefined && e.exp <= this.now()) {
      this.strings.delete(key);
      return undefined;
    }
    return e;
  }
  async get(key: string) {
    return this.live(key)?.v ?? null;
  }
  async set(key: string, value: string, opts?: { exSeconds?: number; nx?: boolean }) {
    if (opts?.nx && this.live(key)) return false;
    this.strings.set(key, { v: value, ...(opts?.exSeconds ? { exp: this.now() + opts.exSeconds * 1000 } : {}) });
    return true;
  }
  async getdel(key: string) {
    const v = this.live(key)?.v ?? null;
    this.strings.delete(key);
    return v;
  }
  async del(key: string) {
    const had = this.strings.delete(key) || this.hashes.delete(key);
    return had ? 1 : 0;
  }
  async incrWithTtl(key: string, ttlSeconds: number) {
    const cur = this.live(key);
    const n = (cur ? Number(cur.v) : 0) + 1;
    this.strings.set(key, { v: String(n), exp: cur?.exp ?? this.now() + ttlSeconds * 1000 });
    return n;
  }
  async hget(key: string, field: string) {
    return this.hashes.get(key)?.get(field) ?? null;
  }
  async hset(key: string, field: string, value: string) {
    if (!this.hashes.has(key)) this.hashes.set(key, new Map());
    this.hashes.get(key)!.set(field, value);
  }
  async hgetall(key: string) {
    return Object.fromEntries(this.hashes.get(key) ?? []);
  }
  async hdel(key: string, field: string) {
    return this.hashes.get(key)?.delete(field) ? 1 : 0;
  }
  /** Test helper: raw keys. */
  keys() {
    return [...this.strings.keys(), ...this.hashes.keys()];
  }
}

/** Workspace fake. Intentionally mirrors the real interface, which has NO send capability. */
export class FakeWorkspace implements Workspace {
  messages: EmailMessage[] = [];
  events: CalendarEvent[] = [];
  drafts = new Map<string, DraftInput>();
  owner = "stimmel@example.com";
  createDraft = vi.fn(async (input: DraftInput) => {
    const id = `gdraft_${this.drafts.size + 1}`;
    this.drafts.set(id, input);
    return { gmailDraftId: id, ...(input.threadId ? { threadId: input.threadId } : {}) };
  });
  async searchGmail(_q: string, max: number) {
    return this.messages.slice(0, max);
  }
  async getThread(threadId: string) {
    return this.messages.filter((m) => m.threadId === threadId);
  }
  async getMessage(id: string) {
    const m = this.messages.find((x) => x.id === id);
    if (!m) throw new Error(`no message ${id}`);
    return m;
  }
  async listMessageIds(_q: string, max: number) {
    return this.messages.slice(0, max).map((m) => ({ id: m.id, threadId: m.threadId }));
  }
  async listCalendarEvents() {
    return this.events;
  }
  async searchDrive() {
    return [];
  }
  /** Gmail's view of a draft, built from what was drafted. Tests edit `drafts` to simulate Gmail edits. */
  async getDraftEnvelope(id: string) {
    const d = this.drafts.get(id);
    if (!d) return null;
    return { to: d.to.join(", "), cc: (d.cc ?? []).join(", "), bcc: "", subject: d.subject };
  }
  async ownerEmail() {
    return this.owner;
  }
}

/** contacts.lookup fake. Set `result` or `error`; calls are recorded on `lookup`. */
export class FakeContacts implements ContactsLookup {
  result: ContactLookup = { contacts: [], ambiguous: false };
  error: unknown;
  lookup = vi.fn(async (_q: ContactQuery): Promise<ContactLookup> => {
    if (this.error) throw this.error;
    return this.result;
  });
}

export class SpyMailSender implements MailSender {
  sendDraft = vi.fn(async (gmailDraftId: string) => ({ messageId: `msg_for_${gmailDraftId}` }));
}

/** Records approved invites instead of writing to Google Calendar. Ids already "in the calendar" give alreadyExisted. */
export class SpyCalendarInviter implements CalendarInviter {
  events = new Map<string, InviteEvent>();
  error: Error | null = null;
  insertInvite = vi.fn(async (e: InviteEvent): Promise<{ eventId: string; alreadyExisted: boolean; meetLink?: boolean }> => {
    if (this.error) throw this.error;
    if (this.events.has(e.eventId)) return { eventId: e.eventId, alreadyExisted: true };
    this.events.set(e.eventId, e);
    return { eventId: e.eventId, alreadyExisted: false };
  });
}

export class FakePush implements PushSender {
  readonly enabled = true;
  sent: { tokens: string[]; msg: PushMessage }[] = [];
  async send(tokens: string[], msg: PushMessage) {
    this.sent.push({ tokens, msg });
    return { sent: tokens.length, failed: 0, invalidTokens: [] };
  }
  dataSent: { tokens: string[]; data: Record<string, string>; priority: "high" | "normal" | undefined }[] = [];
  /** Tokens to report as invalid on the next sendData. */
  invalidOnData: string[] = [];
  /** Throw from sendData (FCM outage). */
  dataError: Error | null = null;
  async sendData(tokens: string[], data: Record<string, string>, priority?: "high" | "normal") {
    if (this.dataError) throw this.dataError;
    this.dataSent.push({ tokens, data, priority });
    const invalidTokens = tokens.filter((t) => this.invalidOnData.includes(t));
    return { sent: tokens.length - invalidTokens.length, failed: invalidTokens.length, invalidTokens };
  }
}

/** Records Web Push sends; `outcomes` maps an endpoint to what the push service "returns". */
export class FakeWebPush implements WebPushSender {
  enabled = true;
  readonly publicKey = "BFakeVapidPublicKey";
  sent: { sub: WebPushSubscription; payload: string; opts: WebPushOptions }[] = [];
  outcomes = new Map<string, WebPushOutcome>();
  error: Error | null = null;
  async send(sub: WebPushSubscription, payload: string, opts: WebPushOptions): Promise<WebPushOutcome> {
    if (this.error) throw this.error;
    this.sent.push({ sub, payload, opts });
    return this.outcomes.get(sub.endpoint) ?? { status: "sent" };
  }
}

/** Scripted LLM: each call returns the next response (or computes it from params). */
export class ScriptedLLM implements LLM {
  calls: CreateParams[] = [];
  constructor(private readonly script: ((p: CreateParams, i: number) => Anthropic.Message)[]) {}
  async create(p: CreateParams): Promise<Anthropic.Message> {
    // Deep-copy so later mutation of the messages array doesn't rewrite history.
    this.calls.push(JSON.parse(JSON.stringify(p)));
    const step = this.script[Math.min(this.calls.length - 1, this.script.length - 1)];
    if (!step) throw new Error("ScriptedLLM: no script");
    return step(p, this.calls.length - 1);
  }
}

let toolSeq = 0;
export function msg(content: (Anthropic.TextBlock | Anthropic.ToolUseBlock)[], stop: Anthropic.StopReason = "tool_use"): Anthropic.Message {
  return {
    id: `msg_${++toolSeq}`,
    type: "message",
    role: "assistant",
    model: "claude-test-model",
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  } as unknown as Anthropic.Message;
}
export function toolUse(name: string, input: unknown): Anthropic.ToolUseBlock {
  return { type: "tool_use", id: `toolu_${++toolSeq}`, name, input, caller: { type: "direct" } } as unknown as Anthropic.ToolUseBlock;
}
export function text(t: string): Anthropic.TextBlock {
  return { type: "text", text: t, citations: null } as unknown as Anthropic.TextBlock;
}

export interface TestDeps extends Deps {
  kv: MemoryKV;
  ws: FakeWorkspace;
  contacts: FakeContacts;
  sender: SpyMailSender;
  inviter: SpyCalendarInviter;
  pushFake: FakePush;
  webPushFake: FakeWebPush;
  zoom: FakeZoomRooms;
  outlook: FakeOutlookMail;
  setNow(d: Date): void;
}

/** Outlook mail fake (read-only, like `OutlookMail`). `connected = false` throws OutlookNotConnectedError. */
export class FakeOutlookMail implements OutlookMailReader {
  connected = true;
  messages: EmailMessage[] = [];
  owner = "stimmel@contoso.com";
  calls: { op: string; arg?: unknown }[] = [];
  private check(op: string, arg?: unknown) {
    this.calls.push({ op, ...(arg !== undefined ? { arg } : {}) });
    if (!this.connected) throw new OutlookNotConnectedError();
  }
  async search(query: string, max: number) {
    this.check("search", query);
    return this.messages.slice(0, max);
  }
  async listRecentIds(since: Date, max: number) {
    this.check("list_ids", since.toISOString());
    return this.messages.slice(0, max).map((m) => ({ id: m.id, threadId: m.threadId }));
  }
  async getMessage(id: string) {
    this.check("message", id);
    const m = this.messages.find((x) => x.id === id);
    if (!m) throw new Error(`no message ${id}`);
    return m;
  }
  async getThread(threadId: string) {
    this.check("thread", threadId);
    return this.messages.filter((m) => m.threadId === threadId);
  }
  async account() {
    this.check("account");
    return { email: this.owner };
  }
}

/** Records Zoom room requests instead of calling Zoom. */
export class FakeZoomRooms implements ZoomRooms {
  created: In<"video.create_room">[] = [];
  error: Error | null = null;
  async create(input: In<"video.create_room">): Promise<VideoRoom> {
    if (this.error) throw this.error;
    this.created.push(input);
    const n = this.created.length;
    return { meetingId: `8${n}0000000${n}`, joinUrl: `https://us02web.zoom.us/j/8${n}0000000${n}?pwd=abc`, passcode: "123456", ...(input.start ? { start: input.start } : {}) };
  }
}

export function makeDeps(
  opts: { llm?: LLM; now?: Date; transcriber?: Transcriber; tts?: SpeechSynthesizer; googleConnected?: boolean; zoom?: boolean; zoomAuth?: (connections: ConnectionStore) => ZoomAuth; outlook?: boolean; outlookAuth?: (connections: ConnectionStore) => MicrosoftAuth; kroger?: KrogerApi; krogerAuth?: (connections: ConnectionStore) => KrogerAuth } = {},
): TestDeps {
  let now = opts.now ?? new Date("2026-10-16T15:00:00Z");
  const clock = () => now;
  const kv = new MemoryKV(() => now.getTime());
  const tenants = new TenantRegistry(kv, clock);
  const profile = new ProfileStore(kv, "t", async () => "owner", clock);
  const repos = createRepos(kv, { prefix: "t", clock, timeZone: async () => (await profile.resolve()).timezone, conversationTtlSeconds: 3600, conversationMaxMessages: 20 });
  const key = randomBytes(32);
  const connections = new ConnectionStore(kv, "t", () => ({ current: key }));
  const ws = new FakeWorkspace();
  const contacts = new FakeContacts();
  const sender = new SpyMailSender();
  const inviter = new SpyCalendarInviter();
  const pushFake = new FakePush();
  const webPushFake = new FakeWebPush();
  const zoom = new FakeZoomRooms();
  let zoomAuth: ZoomAuth | null | undefined; // one shared instance, like buildDeps
  const outlook = new FakeOutlookMail();
  let outlookAuth: MicrosoftAuth | null | undefined;
  let krogerAuth: KrogerAuth | null | undefined;
  const krogerGrocery = opts.kroger ? new KrogerGrocery(opts.kroger, new KvSearchedProducts(kv, "t", undefined, () => now.getTime())) : null;
  const connected = opts.googleConnected ?? true;
  const workspace = async (): Promise<Workspace> => {
    if (!connected) {
      const { GoogleNotConnectedError } = await import("@/lib/google/auth");
      throw new GoogleNotConnectedError();
    }
    return ws;
  };
  const contactsFactory = async (): Promise<ContactsLookup> => {
    if (!connected) {
      const { GoogleNotConnectedError } = await import("@/lib/google/auth");
      throw new GoogleNotConnectedError();
    }
    return contacts;
  };
  const deps: TestDeps = {
    kv,
    repos,
    clock,
    tenant: { id: null, prefix: "t" },
    tenants,
    connectorRequests: new ConnectorRequestQueue(kv, tenants, clock),
    llm: () => {
      if (!opts.llm) throw new Error("no LLM configured for this test");
      return opts.llm;
    },
    connections,
    googleTokens: new GoogleTokenStore(connections),
    connectors: () => [
      new GoogleConnector(workspace, contactsFactory),
      ...(opts.zoom || opts.zoomAuth ? [new ZoomConnector(async () => zoom)] : []),
      ...(opts.outlook || opts.outlookAuth ? [new OutlookConnector(async () => outlook)] : []),
      ...(krogerGrocery ? [new KrogerConnector(async () => krogerGrocery, connections)] : []),
    ],
    zoomAuth: () => (zoomAuth ??= opts.zoomAuth?.(connections) ?? null),
    outlookAuth: () => (outlookAuth ??= opts.outlookAuth?.(connections) ?? null),
    krogerAuth: () => (krogerAuth ??= opts.krogerAuth?.(connections) ?? null),
    senders: () =>
      buildSenders({
        google: { workspace, mailer: async () => sender, calendar: async () => inviter },
        clock,
        // Same wiring as lib/deps.ts.
        videoRooms: {
          create: (input) => invokeCapability(deps, "video.create_room", input, { caller: "task" }),
          save: (draftId, room) => repos.drafts.setVideoRoom(draftId, room),
        },
      }),
    push: () => pushFake,
    webPush: () => webPushFake,
    webPushSubs: new WebPushStore(kv, "t", () => ({ current: key })),
    alertSettings: new AlertSettingsStore(kv, "t"),
    profile,
    transcriber: () =>
      opts.transcriber ?? {
        name: "fake",
        transcribe: async () => "fake transcript",
      },
    tts: () =>
      opts.tts ?? {
        name: "fake",
        synthesize: async () => ({ wav: pcm16ToWav(new Uint8Array(4800), 24000), sampleRate: 24000 }),
      },
    ws,
    contacts,
    sender,
    inviter,
    pushFake,
    webPushFake,
    zoom,
    outlook,
    setNow: (d: Date) => {
      now = d;
    },
  };
  return deps;
}

export function req(
  method: string,
  path: string,
  init: { token?: string; body?: unknown; headers?: Record<string, string>; raw?: BodyInit } = {},
): NextRequest {
  const headers = new Headers(init.headers);
  if (init.token) headers.set("authorization", `Bearer ${init.token}`);
  let body: BodyInit | undefined = init.raw;
  if (init.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(init.body);
  }
  return new NextRequest(new URL(path, "http://localhost:3000"), { method, headers, ...(body !== undefined ? { body } : {}) });
}

export function params<P>(p: P) {
  return { params: Promise.resolve(p) };
}

export async function pairDevice(deps: TestDeps, kind: DeviceKind = "watch") {
  const { token, device } = await deps.repos.devices.create(kind);
  return { token, device };
}

/** Route context for routes with no dynamic segment (route exports always take a context). */
export const NO_PARAMS = params<Record<string, never>>({});

/**
 * An unsigned Google ID token as the token endpoint returns it (accounts A3-ii reads only its
 * issuer, audience, expiry and `sub`). `sub` defaults to a stable value derived from `email`.
 */
export function fakeGoogleIdToken(email: string, opts: { sub?: string; aud?: string; iss?: string; exp?: number } = {}): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const claims = {
    iss: opts.iss ?? "https://accounts.google.com",
    aud: opts.aud ?? process.env.GOOGLE_CLIENT_ID ?? "cid.apps.googleusercontent.com",
    exp: opts.exp ?? 4_102_444_800, // 2100-01-01
    sub: opts.sub ?? `sub-${email.toLowerCase().replace(/[^a-z0-9]/g, "_")}`,
    email,
  };
  return `${b64({ alg: "RS256", typ: "JWT" })}.${b64(claims)}.sig`;
}
