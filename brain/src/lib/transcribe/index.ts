import { optional, required } from "../env";
import type { ProfileStore } from "../profile";

export interface TranscribeOptions {
  /**
   * Names/terms to bias recognition for THIS caller's tenant (`transcriptionVocabulary`). When
   * given it replaces the transcriber's built-in list, so one tenant's names never reach another
   * tenant's transcriptions. An empty list sends no hint at all.
   */
  vocabulary?: readonly string[];
}

export interface Transcriber {
  readonly name: string;
  /** `wav` is a validated 16 kHz mono PCM16 WAV file. */
  transcribe(wav: Uint8Array, opts?: TranscribeOptions): Promise<string>;
}

export class TranscriptionError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = "TranscriptionError";
  }
}

type FetchLike = typeof fetch;

async function failure(provider: string, res: Response): Promise<TranscriptionError> {
  const detail = (await res.text().catch(() => "")).slice(0, 300);
  return new TranscriptionError(`${provider} transcription failed (${res.status}): ${detail}`, res.status);
}

/** OpenAI Whisper-compatible `/v1/audio/transcriptions` (multipart upload). */
export class OpenAIWhisperTranscriber implements Transcriber {
  readonly name = "openai-whisper";
  constructor(
    private readonly apiKey: string,
    private readonly model = "whisper-1",
    private readonly baseUrl = "https://api.openai.com/v1",
    private readonly language: string | undefined = "en",
    private readonly fetchImpl: FetchLike = fetch,
    private readonly prompt?: string,
  ) {}

  async transcribe(wav: Uint8Array, opts: TranscribeOptions = {}): Promise<string> {
    const prompt = opts.vocabulary ? opts.vocabulary.join(", ") : this.prompt;
    const form = new FormData();
    form.append("file", new Blob([wav as BlobPart], { type: "audio/wav" }), "utterance.wav");
    form.append("model", this.model);
    form.append("response_format", "json");
    if (this.language) form.append("language", this.language);
    if (prompt) form.append("prompt", prompt);
    const res = await this.fetchImpl(`${this.baseUrl.replace(/\/$/, "")}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw await failure("OpenAI", res);
    const json = (await res.json()) as { text?: unknown };
    return typeof json.text === "string" ? json.text.trim() : "";
  }
}

/** Deepgram pre-recorded `/v1/listen` (raw body upload). */
export class DeepgramTranscriber implements Transcriber {
  readonly name = "deepgram";
  constructor(
    private readonly apiKey: string,
    private readonly model = "nova-3",
    private readonly language = "en",
    private readonly fetchImpl: FetchLike = fetch,
    private readonly keyterms: string[] = [],
  ) {}

  async transcribe(wav: Uint8Array, opts: TranscribeOptions = {}): Promise<string> {
    const params = new URLSearchParams({ model: this.model, smart_format: "true", punctuate: "true", language: this.language });
    for (const term of opts.vocabulary ?? this.keyterms) params.append("keyterm", term);
    const res = await this.fetchImpl(`https://api.deepgram.com/v1/listen?${params}`, {
      method: "POST",
      headers: { Authorization: `Token ${this.apiKey}`, "Content-Type": "audio/wav" },
      body: wav as BodyInit,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw await failure("Deepgram", res);
    const json = (await res.json()) as {
      results?: { channels?: { alternatives?: { transcript?: string }[] }[] };
    };
    return json.results?.channels?.[0]?.alternatives?.[0]?.transcript?.trim() ?? "";
  }
}

/** Always in every tenant's hint: the product's own name. */
export const PRODUCT_VOCABULARY: readonly string[] = ["SideKiqq"];
export const VOCABULARY_MAX_TERMS = 50;
export const VOCABULARY_MAX_TERM_LENGTH = 100;

/** Trims, drops empties, over-long terms and case-insensitive repeats, and caps the count. */
export function cleanVocabulary(terms: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of terms) {
    // Control characters become spaces; format characters (ZWJ, soft hyphen, bidi marks) are dropped.
    const t = raw.replace(/\p{Cc}/gu, " ").replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").trim();
    if (!t || t.length > VOCABULARY_MAX_TERM_LENGTH) continue;
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
    if (out.length >= VOCABULARY_MAX_TERMS) break;
  }
  return out;
}

let warnedVocabulary = false;

/**
 * The owner account's hint list: `TRANSCRIBE_VOCABULARY` (comma-separated; it may name the owner's
 * clients, e.g. "Outcrop Manor") or, when unset/empty, SideKiqq + the owner's profile name.
 */
export function ownerVocabulary(ownerName: string | null): string[] {
  const env = (optional("TRANSCRIBE_VOCABULARY") ?? "").split(",");
  const fromEnv = cleanVocabulary(env);
  const given = env.map((t) => t.trim()).filter(Boolean);
  if (fromEnv.length < new Set(given.map((t) => t.toLowerCase())).size && !warnedVocabulary) {
    warnedVocabulary = true;
    console.warn(`[transcribe] TRANSCRIBE_VOCABULARY: some terms were dropped (max ${VOCABULARY_MAX_TERMS} terms of ${VOCABULARY_MAX_TERM_LENGTH} characters)`);
  }
  if (fromEnv.length) return fromEnv;
  return cleanVocabulary([...PRODUCT_VOCABULARY, ...(ownerName ? [ownerName] : [])]);
}

/**
 * The vocabulary hint for one tenant's transcriptions (docs/WEBAPP.md §10, A3 profile):
 *  - owner tenant: `ownerVocabulary` (env list, else SideKiqq + the owner's name);
 *  - any other tenant, or one whose owner check can't be read: SideKiqq + that tenant's own profile
 *    name. `TRANSCRIBE_VOCABULARY` and the owner's name never reach a customer's provider request.
 * Never throws: an unreadable profile gives the product name only.
 */
export async function transcriptionVocabulary(profile: Pick<ProfileStore, "resolveWithKind">): Promise<string[]> {
  const { kind, profile: p } = await profile.resolveWithKind();
  if (kind === "owner") return ownerVocabulary(p.name);
  return cleanVocabulary([...PRODUCT_VOCABULARY, ...(p.name ? [p.name] : [])]);
}

export function transcriberFromEnv(): Transcriber {
  const provider = (optional("TRANSCRIBE_PROVIDER") ?? "openai-whisper").toLowerCase();
  switch (provider) {
    case "openai-whisper":
    case "openai":
    case "whisper":
      return new OpenAIWhisperTranscriber(
        required("OPENAI_API_KEY"),
        optional("OPENAI_TRANSCRIBE_MODEL") ?? "whisper-1",
        optional("OPENAI_BASE_URL") ?? "https://api.openai.com/v1",
        optional("TRANSCRIBE_LANGUAGE") ?? "en",
        fetch,
      );
    case "deepgram":
      return new DeepgramTranscriber(
        required("DEEPGRAM_API_KEY"),
        optional("DEEPGRAM_MODEL") ?? "nova-3",
        optional("TRANSCRIBE_LANGUAGE") ?? "en",
        fetch,
      );
    default:
      throw new TranscriptionError(`Unknown TRANSCRIBE_PROVIDER "${provider}" (use "openai-whisper" or "deepgram")`);
  }
}
