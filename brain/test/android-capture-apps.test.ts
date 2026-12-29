import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ANDROID_APPS } from "../src/lib/channels/apps";
import { INGEST_MAX_MESSAGES } from "../src/lib/models";

// docs/CHANNELS.md §5.1: the phone's message capture (android/phone …/capture) may only read apps
// the brain's ingest allowlist knows, or every batch from that app is refused with 400 and dropped.
// This keeps the two lists from drifting.

const repo = join(__dirname, "..", "..");
const capture = "android/phone/src/main/java/com/sidekiqq/phone/capture";
const read = (p: string) => readFileSync(join(repo, p), "utf8");

function phonePackages(): string[] {
  const kt = read(`${capture}/CaptureApps.kt`);
  return [...kt.matchAll(/const\s+val\s+\w+\s*=\s*"([^"]+)"/g)].map((m) => m[1]!);
}

describe("Android message capture vs. the ingest allowlist", () => {
  it("captures only packages the brain accepts", () => {
    const pkgs = phonePackages();
    expect(pkgs.length).toBeGreaterThan(0);
    for (const p of pkgs) expect(Object.keys(ANDROID_APPS)).toContain(p);
  });

  it("is the SMS + Messenger slice (no read-only Facebook app or WhatsApp yet)", () => {
    const kinds = new Set(phonePackages().map((p) => ANDROID_APPS[p]!.kind));
    expect([...kinds].sort()).toEqual(["messenger", "sms"]);
    expect(phonePackages()).not.toContain("com.whatsapp");
  });

  it("batches no more than the brain takes per call", () => {
    const kt = read(`${capture}/CaptureQueue.kt`);
    const max = Number(kt.match(/MAX_BATCH_MESSAGES\s*=\s*(\d+)/)?.[1]);
    const bytes = Number(kt.match(/MAX_BATCH_BYTES\s*=\s*([\d_]+)/)?.[1]?.replace(/_/g, ""));
    expect(max).toBeGreaterThan(0);
    expect(max).toBeLessThanOrEqual(INGEST_MAX_MESSAGES);
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThan(64 * 1024);
  });

  it("the capture code never touches notification actions or sends", () => {
    const service = read(`${capture}/MessageCaptureService.kt`)
      .split("\n")
      .filter((l) => !/^\s*(\*|\/\/|\/\*\*)/.test(l))
      .join("\n");
    for (const word of ["PendingIntent", "RemoteInput", ".actions", "cancelNotification", "approveDraft"]) {
      expect(service).not.toContain(word);
    }
  });
});
