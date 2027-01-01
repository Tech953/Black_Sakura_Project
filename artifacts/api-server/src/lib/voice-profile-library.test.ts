import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  REBECCA_PROFILE_ID,
  REBECCA_PROFILE_SHA256,
  readVoiceProfileLibrary,
  stageCrewDraftSource,
  stageRebeccaSource,
  verifyRebeccaSource,
} from "./voice-profile-library";

const roots: string[] = [];
async function tempRoot() {
  const root = await mkdtemp(join(tmpdir(), "voice-profile-library-test-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("local voice profile library", () => {
  it("rejects the available mismatched Rebecca JSON without saving it", async () => {
    const root = await tempRoot();
    const mismatch = Buffer.from(JSON.stringify({
      profile: { id: REBECCA_PROFILE_ID, revision: 2, schema_version: "1.0.0" },
    }));
    expect(() => verifyRebeccaSource(mismatch)).toThrow(/SHA-256 mismatch/);
    await expect(stageRebeccaSource(root, mismatch)).rejects.toThrow(/SHA-256 mismatch/);
    await expect(readFile(join(root, "profile-library", "audited",
      "Rebecca_Final_Audited_Voice_Profile.json"))).rejects.toThrow();
    expect(REBECCA_PROFILE_SHA256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("preserves the complete crew Markdown and records only draft metadata", async () => {
    const root = await tempRoot();
    const original = Buffer.from([
      "# Sasha Yakovleva",
      "Draft notes stay as supplied.",
      "# T-Bug",
      "# Arezo",
      "# Ilex",
      "",
    ].join("\n"), "utf8");
    const result = await stageCrewDraftSource(root, original);
    const stored = await readFile(join(root, "profile-library", "drafts",
      "Ch-IO-crew-voice-profiles-draft.md"));
    const metadata = JSON.parse(await readFile(join(root, "profile-library", "drafts",
      "crew-drafts.metadata.json"), "utf8"));
    expect(stored).toEqual(original);
    expect(result).toMatchObject({ revision: 1, unaudited: true });
    expect(metadata.bindingAllowed).toBe(false);
    expect(metadata.drafts).toHaveLength(4);
    expect(metadata.drafts.every((draft: { profileId: unknown; referenceAudio: unknown; acousticMeasurements: unknown; audited: boolean }) =>
      draft.profileId === null && draft.referenceAudio === null &&
      draft.acousticMeasurements === null && draft.audited === false)).toBe(true);
  });

  it("stages and reads back the exact supplied Task 902 crew Markdown in isolation", async () => {
    const root = await tempRoot();
    const sourcePath = fileURLToPath(new URL(
      "../../../../voice-profiles/task902/Ch-IO-crew-voice-profiles-draft.md",
      import.meta.url,
    ));
    const original = await readFile(sourcePath);
    const expectedHash = "570ab7e3c6a4b207f3da7b48863ed5a70d749b36aff274b3cb6471b06da9aea4";
    expect(createHash("sha256").update(original).digest("hex")).toBe(expectedHash);

    const result = await stageCrewDraftSource(root, original);
    const stored = await readFile(join(root, "profile-library", "drafts",
      "Ch-IO-crew-voice-profiles-draft.md"));
    const library = await readVoiceProfileLibrary(root);
    expect(stored).toEqual(original);
    expect(result).toMatchObject({
      sourceSha256: expectedHash,
      revision: 1,
      unaudited: true,
      drafts: ["Sasha Yakovleva", "T-Bug", "Arezo", "Ilex"],
    });
    expect(library.crewDrafts).toHaveLength(4);
    expect(library.crewDrafts.every((draft) =>
      draft.revision === 1 && draft.status === "draft_only" &&
      draft.audited === false && draft.profileId === null &&
      draft.referenceAudio === null && draft.acousticMeasurements === null)).toBe(true);
  });

  it("refuses to claim Studio verification when the source hash cannot be rechecked", async () => {
    const root = await tempRoot();
    const directory = join(root, "profile-library", "audited");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "Rebecca_Final_Audited_Voice_Profile.json"), "not the approved source");
    await writeFile(join(directory, "Rebecca_Final_Audited_Voice_Profile.verification.json"),
      JSON.stringify({ profileId: REBECCA_PROFILE_ID, localStudioReference: "pending" }));
    const { setRebeccaStudioReference } = await import("./voice-profile-library");
    await expect(setRebeccaStudioReference(root, true)).rejects.toThrow(/SHA-256/);
  });
});
