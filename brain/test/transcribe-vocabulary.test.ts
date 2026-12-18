import { afterEach, describe, expect, it, vi } from "vitest";
import { setDeps } from "@/lib/deps";
import {
  cleanVocabulary,
  DeepgramTranscriber,
  OpenAIWhisperTranscriber,
  ownerVocabulary,
  transcriberFromEnv,
  transcriptionVocabulary,
  VOCABULARY_MAX_TERMS,
  type TranscribeOptions,
} from "@/lib/transcribe";
import { encodeWav } from "@/lib/transcribe/wav";
import { ProfileStore, profileDefaultsKind } from "@/lib/profile";
import { customerTenantDeps } from "@/lib/tenancy";
import { POST as transcribe } from "@/app/api/transcribe/route";
import { makeDeps, MemoryKV, pairDevice, params, req } from "./fakes";

const wav = encodeWav(new Int16Array(16000));
const SAVED = {
  OWNER_NAME: process.env.OWNER_NAME,
  TRANSCRIBE_VOCABULARY: process.env.TRANSCRIBE_VOCABULARY,
  TRANSCRIBE_PROVIDER: process.env.TRANSCRIBE_PROVIDER,
  DEEPGRAM_API_KEY: process.env.DEEPGRAM_API_KEY,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
};

afterEach(() => {
  for (const [k, v] of Object.entries(SAVED)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function recordingTranscriber() {
  const calls: (TranscribeOptions | undefined)[] = [];
  return {
    calls,
    t: { name: "rec", transcribe: async (_w: Uint8Array, opts?: TranscribeOptions) => (calls.push(opts), "ok") },
  };
}

const post = (token: string) =>
  transcribe(req("POST", "/api/transcribe", { token, raw: wav as BodyInit, headers: { "content-type": "audio/wav" } }), params({}));

describe("cleanVocabulary / ownerVocabulary", () => {
  it("trims, de-dupes case-insensitively, drops empty/over-long/control-character runs and caps the count", () => {
    expect(cleanVocabulary([" SideKiqq ", "sidekiqq", "", "Outcrop\nManor", "x".repeat(101), "Ka\u00adren"])).toEqual(["SideKiqq", "Outcrop Manor", "Karen"]);
    const many = Array.from({ length: VOCABULARY_MAX_TERMS + 10 }, (_, i) => `term${i}`);
    expect(cleanVocabulary(many)).toHaveLength(VOCABULARY_MAX_TERMS);
  });

  it("owner: TRANSCRIBE_VOCABULARY when set, else SideKiqq + the owner's name", () => {
    process.env.TRANSCRIBE_VOCABULARY = "SideKiqq, Outcrop Manor ,";
    expect(ownerVocabulary("Pat Owner")).toEqual(["SideKiqq", "Outcrop Manor"]);
    process.env.TRANSCRIBE_VOCABULARY = " , ";
    expect(ownerVocabulary("Pat Owner")).toEqual(["SideKiqq", "Pat Owner"]);
    delete process.env.TRANSCRIBE_VOCABULARY;
    expect(ownerVocabulary("Pat Owner")).toEqual(["SideKiqq", "Pat Owner"]);
    expect(ownerVocabulary(null)).toEqual(["SideKiqq"]);
  });
});

describe("transcriptionVocabulary per tenant", () => {
  it("owner gets the env list; a customer gets SideKiqq + its own name only", async () => {
    process.env.TRANSCRIBE_VOCABULARY = "SideKiqq,Stimmel,Outcrop Manor";
    const kv = new MemoryKV();
    const owner = new ProfileStore(kv, "sk", async () => "owner");
    expect(await transcriptionVocabulary(owner)).toEqual(["SideKiqq", "Stimmel", "Outcrop Manor"]);

    const customer = new ProfileStore(kv, "sk:t:abc", async () => "customer");
    expect(await transcriptionVocabulary(customer)).toEqual(["SideKiqq"]);
    await customer.set({ name: "Dana Kim" });
    expect(await transcriptionVocabulary(customer)).toEqual(["SideKiqq", "Dana Kim"]);
  });

  it("an unreadable owner check or profile store never gives a customer the owner's list", async () => {
    process.env.TRANSCRIBE_VOCABULARY = "SideKiqq,Stimmel";
    const kv = new MemoryKV();
    const unsure = new ProfileStore(kv, "sk:t:abc", async () => {
      throw new Error("g:owner unreadable");
    });
    expect(await transcriptionVocabulary(unsure)).toEqual(["SideKiqq"]);

    // The real wiring: a customer-shaped prefix whose g:owner read fails.
    const real = new ProfileStore(kv, "sk:t:abc", profileDefaultsKind({ id: "abc", prefix: "sk:t:abc" }, () => Promise.reject(new Error("down"))));
    expect(await transcriptionVocabulary(real)).toEqual(["SideKiqq"]);

    const broken = new MemoryKV();
    vi.spyOn(broken, "get").mockRejectedValue(new Error("down"));
    expect(await transcriptionVocabulary(new ProfileStore(broken, "sk:t:abc", async () => "customer"))).toEqual(["SideKiqq"]);
  });
});

describe("/api/transcribe sends the caller's tenant vocabulary", () => {
  it("owner device: env list; customer device: never the owner's env list or name", async () => {
    process.env.OWNER_NAME = "Pat Owner";
    process.env.TRANSCRIBE_VOCABULARY = "SideKiqq,Pat Owner,Outcrop Manor";
    const rec = recordingTranscriber();
    const deps = makeDeps({ transcriber: rec.t });
    setDeps(deps);

    const { token: ownerToken } = await pairDevice(deps, "phone");
    expect((await post(ownerToken)).status).toBe(200);
    expect(rec.calls[0]).toEqual({ vocabulary: ["SideKiqq", "Pat Owner", "Outcrop Manor"] });

    const cdeps = customerTenantDeps(deps, await deps.tenants.createCustomerTenant());
    const { token } = await cdeps.repos.devices.create("watch");
    expect((await post(token)).status).toBe(200);
    expect(rec.calls[1]).toEqual({ vocabulary: ["SideKiqq"] });

    await cdeps.profile.set({ name: "Dana Kim" });
    expect((await post(token)).status).toBe(200);
    expect(rec.calls[2]).toEqual({ vocabulary: ["SideKiqq", "Dana Kim"] });
    expect(JSON.stringify(rec.calls.slice(1))).not.toMatch(/Pat Owner|Outcrop|Stimmel/);
  });

  it("an owner moved onto a customer-shaped prefix (g:owner names it) still gets the env list", async () => {
    process.env.TRANSCRIBE_VOCABULARY = "SideKiqq,Outcrop Manor";
    const deps = makeDeps({});
    const record = await deps.tenants.createCustomerTenant();
    const cdeps = customerTenantDeps(deps, record);
    expect(cdeps.tenant.prefix).toMatch(/:t:/);
    const moved = new ProfileStore(deps.kv, cdeps.tenant.prefix, profileDefaultsKind(cdeps.tenant, async () => record.id));
    expect(await transcriptionVocabulary(moved)).toEqual(["SideKiqq", "Outcrop Manor"]);
  });

  it("owner without TRANSCRIBE_VOCABULARY: SideKiqq + the owner's name", async () => {
    process.env.OWNER_NAME = "Pat Owner";
    delete process.env.TRANSCRIBE_VOCABULARY;
    const rec = recordingTranscriber();
    const deps = makeDeps({ transcriber: rec.t });
    setDeps(deps);
    const { token } = await pairDevice(deps, "phone");
    expect((await post(token)).status).toBe(200);
    expect(rec.calls[0]).toEqual({ vocabulary: ["SideKiqq", "Pat Owner"] });
  });
});

describe("providers use the per-call vocabulary, not a baked-in one", () => {
  const ok = (body: unknown) => vi.fn(async (_u: string | URL | Request, _i?: RequestInit) => new Response(JSON.stringify(body), { status: 200 }));

  it("Whisper: per-call list replaces the constructor prompt; an empty list sends no prompt", async () => {
    const f = ok({ text: "hi" });
    const t = new OpenAIWhisperTranscriber("k", "whisper-1", "https://x.test/v1", "en", f as unknown as typeof fetch, "SideKiqq, Stimmel");
    await t.transcribe(wav, { vocabulary: ["SideKiqq", "Dana Kim"] });
    expect((f.mock.calls[0]![1]!.body as FormData).get("prompt")).toBe("SideKiqq, Dana Kim");
    await t.transcribe(wav, { vocabulary: [] });
    expect((f.mock.calls[1]![1]!.body as FormData).get("prompt")).toBeNull();
    await t.transcribe(wav);
    expect((f.mock.calls[2]![1]!.body as FormData).get("prompt")).toBe("SideKiqq, Stimmel");
  });

  it("Deepgram: per-call keyterms replace the constructor list", async () => {
    const f = ok({ results: { channels: [{ alternatives: [{ transcript: "hi" }] }] } });
    const t = new DeepgramTranscriber("k", "nova-3", "en", f as unknown as typeof fetch, ["Stimmel"]);
    await t.transcribe(wav, { vocabulary: ["SideKiqq", "Dana Kim"] });
    const url = new URL(String(f.mock.calls[0]![0]));
    expect(url.searchParams.getAll("keyterm")).toEqual(["SideKiqq", "Dana Kim"]);
  });

  it("transcriberFromEnv no longer bakes TRANSCRIBE_VOCABULARY in", async () => {
    process.env.TRANSCRIBE_VOCABULARY = "SideKiqq,Stimmel";
    process.env.TRANSCRIBE_PROVIDER = "openai-whisper";
    process.env.OPENAI_API_KEY = "k";
    const f = ok({ text: "hi" });
    vi.stubGlobal("fetch", f);
    try {
      await transcriberFromEnv().transcribe(wav);
      expect((f.mock.calls[0]![1]!.body as FormData).get("prompt")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
