import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SourceSchema } from "../src/lib/models";

// docs/CHANNELS.md §2: the native apps must decode unknown `source.kind` values before the brain
// emits new ones ("message", "voicemail"), or one channel-sourced commitment fails the whole
// `GET /api/commitments` decode on the phone, watch and iPhone. These checks keep the clients
// tolerant and stop the brain from emitting the new kinds by accident.

const repo = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(repo, p), "utf8");

describe("source.kind tolerance (docs/CHANNELS.md §2)", () => {
  it("Kotlin CommitmentSource.kind is a plain string, not an enum", () => {
    const kt = read("android/shared/src/main/java/com/sidekiqq/shared/model/Models.kt");
    expect(kt).not.toMatch(/enum\s+class\s+SourceKind\b/);
    expect(kt).toMatch(/object\s+SourceKind\b/);
    const source = kt.match(/data\s+class\s+CommitmentSource\s*\(([\s\S]*?)\)/);
    expect(source?.[1]).toMatch(/val\s+kind:\s*String\b/);
  });

  it("Swift SourceKind is an open string wrapper, not an enum", () => {
    const swift = read("apple/SideKiqqKit/Sources/SideKiqqKit/Models.swift");
    expect(swift).not.toMatch(/enum\s+SourceKind\b/);
    expect(swift).toMatch(/struct\s+SourceKind\s*:\s*RawRepresentable/);
    // A custom single-value decoder, so any string decodes.
    const body = swift.slice(swift.indexOf("struct SourceKind"));
    expect(body.slice(0, body.indexOf("\n}"))).toMatch(/init\(from decoder: Decoder\)/);
  });

  it("both clients already know the reserved channel kinds", () => {
    const kt = read("android/shared/src/main/java/com/sidekiqq/shared/model/Models.kt");
    const swift = read("apple/SideKiqqKit/Sources/SideKiqqKit/Models.swift");
    const block = (src: string, start: string) => {
      const rest = src.slice(src.indexOf(start));
      return rest.slice(0, rest.indexOf("\n}"));
    };
    const ktBlock = block(kt, "object SourceKind");
    const swiftBlock = block(swift, "struct SourceKind");
    for (const kind of ["message", "voicemail"]) {
      expect(ktBlock).toContain(`"${kind}"`);
      expect(swiftBlock).toContain(`"${kind}"`);
    }
  });

  it("the brain does not emit channel source kinds yet", () => {
    // Widen this only in the extraction PR, after tolerant phone/watch/iPhone builds have shipped.
    expect(SourceSchema.shape.kind.options).toEqual(["email", "meeting", "voice"]);
  });
});
