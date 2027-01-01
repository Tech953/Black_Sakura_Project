import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export const REBECCA_PROFILE_ID = "voice_57373fea79f3473e";
export const REBECCA_PROFILE_SHA256 =
  "8578d43205553dc022c8784edaef52cbf6f527d6111aeb52e93feff518c20a29";
export const CREW_DRAFTS = [
  "Sasha Yakovleva",
  "T-Bug",
  "Arezo",
  "Ilex",
] as const;

export type RebeccaVerification = {
  profileId: typeof REBECCA_PROFILE_ID;
  revision: 2;
  sourceSha256: typeof REBECCA_PROFILE_SHA256;
  schemaVersion: "1.0.0";
  audited: true;
  humanListeningReview: "pending";
  windowsExecution: "unverified";
  localStudioReference: "pending" | "verified";
  importedAt: string;
};

export type CrewDraftRecord = {
  name: string;
  revision: 1;
  status: "draft_only";
  audited: false;
  sourceSha256: string;
  profileId: null;
  referenceAudio: null;
  acousticMeasurements: null;
};

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function verifyRebeccaSource(bytes: Buffer): RebeccaVerification {
  const actual = sha256(bytes);
  if (actual !== REBECCA_PROFILE_SHA256) {
    throw new Error(`Rebecca source SHA-256 mismatch: received ${actual}.`);
  }

  let document: Record<string, unknown>;
  try {
    document = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new Error("Verified Rebecca source is not valid UTF-8 JSON.");
  }

  const profile = record(document.profile) ?? record(document.voice_profile) ?? document;
  const context = record(document.engram_context) ?? {};
  const profileId = profile.profile_id ?? profile.profileId ?? profile.id ??
    context.profile_id ?? document.profile_id;
  const revision = profile.revision ?? profile.profile_revision ??
    context.profile_revision ?? document.revision;
  const schemaVersion = profile.schema_version ?? profile.schemaVersion ??
    context.schema_version ?? document.schema_version ?? document.schemaVersion;

  if (profileId !== REBECCA_PROFILE_ID || revision !== 2 || schemaVersion !== "1.0.0") {
    throw new Error("Rebecca source metadata does not match the required profile ID, revision, and schema.");
  }

  return {
    profileId: REBECCA_PROFILE_ID,
    revision: 2,
    sourceSha256: REBECCA_PROFILE_SHA256,
    schemaVersion: "1.0.0",
    audited: true,
    humanListeningReview: "pending",
    windowsExecution: "unverified",
    localStudioReference: "pending",
    importedAt: new Date().toISOString(),
  };
}

async function writeExactFile(directory: string, filename: string, bytes: Buffer): Promise<void> {
  await mkdir(directory, { recursive: true });
  const destination = join(directory, filename);
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
  await rename(temporary, destination);
}

export async function stageRebeccaSource(
  workspace: string,
  bytes: Buffer,
): Promise<RebeccaVerification> {
  const verification = verifyRebeccaSource(bytes);
  const directory = resolve(workspace, "profile-library", "audited");
  await writeExactFile(directory, "Rebecca_Final_Audited_Voice_Profile.json", bytes);
  await writeExactFile(
    directory,
    "Rebecca_Final_Audited_Voice_Profile.verification.json",
    Buffer.from(`${JSON.stringify(verification, null, 2)}\n`),
  );
  return verification;
}

export async function setRebeccaStudioReference(
  workspace: string,
  verified: boolean,
): Promise<RebeccaVerification> {
  const directory = resolve(workspace, "profile-library", "audited");
  const metadataPath = join(directory, "Rebecca_Final_Audited_Voice_Profile.verification.json");
  const current = JSON.parse(await readFile(metadataPath, "utf8")) as RebeccaVerification;
  const source = await readFile(join(directory, "Rebecca_Final_Audited_Voice_Profile.json"));
  if (sha256(source) !== REBECCA_PROFILE_SHA256) {
    throw new Error("Stored Rebecca source no longer matches its verified SHA-256.");
  }
  const updated: RebeccaVerification = {
    ...current,
    localStudioReference: verified ? "verified" : "pending",
  };
  await writeExactFile(directory, "Rebecca_Final_Audited_Voice_Profile.verification.json",
    Buffer.from(`${JSON.stringify(updated, null, 2)}\n`));
  return updated;
}

export async function stageCrewDraftSource(
  workspace: string,
  bytes: Buffer,
): Promise<{ sourceSha256: string; revision: 1; unaudited: true; drafts: string[] }> {
  const text = bytes.toString("utf8");
  if (!text.trim() || text.includes("\u0000")) throw new Error("Crew source must be non-empty Markdown text.");
  const missing = CREW_DRAFTS.filter((name) => !text.includes(name));
  if (missing.length) throw new Error(`Crew Markdown is missing draft names: ${missing.join(", ")}.`);

  const directory = resolve(workspace, "profile-library", "drafts");
  const sourceSha256 = sha256(bytes);
  await writeExactFile(directory, "Ch-IO-crew-voice-profiles-draft.md", bytes);
  const metadata = {
    revision: 1 as const,
    unaudited: true as const,
    bindingAllowed: false as const,
    sourceSha256,
    drafts: CREW_DRAFTS.map((name) => ({
      name,
      revision: 1 as const,
      status: "draft_only" as const,
      audited: false as const,
      sourceSha256,
      profileId: null,
      referenceAudio: null,
      acousticMeasurements: null,
    })),
  };
  await writeExactFile(directory, "crew-drafts.metadata.json",
    Buffer.from(`${JSON.stringify(metadata, null, 2)}\n`));
  return { sourceSha256, revision: 1, unaudited: true, drafts: [...CREW_DRAFTS] };
}

export async function readVoiceProfileLibrary(workspace: string): Promise<{
  rebecca: RebeccaVerification | null;
  crewDrafts: CrewDraftRecord[];
}> {
  const root = resolve(workspace, "profile-library");
  let rebecca: RebeccaVerification | null = null;
  let crewDrafts: CrewDraftRecord[] = [];
  try {
    rebecca = JSON.parse(await readFile(join(root, "audited",
      "Rebecca_Final_Audited_Voice_Profile.verification.json"), "utf8")) as RebeccaVerification;
    const source = await readFile(join(root, "audited", "Rebecca_Final_Audited_Voice_Profile.json"));
    if (
      sha256(source) !== REBECCA_PROFILE_SHA256 ||
      rebecca.profileId !== REBECCA_PROFILE_ID ||
      rebecca.revision !== 2 ||
      rebecca.schemaVersion !== "1.0.0" ||
      rebecca.sourceSha256 !== REBECCA_PROFILE_SHA256 ||
      rebecca.audited !== true
    ) rebecca = null;
  } catch {
    rebecca = null;
  }
  try {
    const metadata = JSON.parse(await readFile(join(root, "drafts", "crew-drafts.metadata.json"), "utf8"));
    if (Array.isArray(metadata.drafts)) crewDrafts = metadata.drafts as CrewDraftRecord[];
  } catch {
    crewDrafts = [];
  }
  return { rebecca, crewDrafts };
}
