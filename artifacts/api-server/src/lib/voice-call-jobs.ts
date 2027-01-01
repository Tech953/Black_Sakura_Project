import { createHash, randomUUID } from "node:crypto";
import { evaluateVoiceGenerationAudit } from "./voice-generation-audit";
import {
  getVoiceWorkerConfig,
  readVerifiedVoiceAudio,
  runVoiceTask,
  voiceWorkerUnavailableReason,
} from "./voice-worker";
import {
  readVoiceProfileLibrary,
  REBECCA_PROFILE_ID,
  REBECCA_PROFILE_SHA256,
  setRebeccaStudioReference,
} from "./voice-profile-library";

export const HOST_VOICE_MAX_TEXT_CHARS = 800;
export const HOST_VOICE_MAX_SPEECH_SEGMENTS = 6;
export const HOST_VOICE_JOB_LIMIT = 8;
export const HOST_VOICE_JOB_TTL_MS = 60 * 60 * 1000;

export type HostProfileSelection = {
  profileId: string;
  revision: number;
  sourceSha256: string;
  approved: true;
};

export const PINNED_REBECCA_SELECTION: HostProfileSelection = Object.freeze({
  profileId: REBECCA_PROFILE_ID,
  revision: 2,
  sourceSha256: REBECCA_PROFILE_SHA256,
  approved: true as const,
});

export type HostVoiceSegment = {
  generationId: string;
  audioSha256: string;
  audioBytes: number;
  durationSeconds: number | null;
};

export type HostVoiceJobStatus =
  | "pending"
  | "processing"
  | "completed"
  | "failed"
  | "canceled";

export type HostVoiceJob = {
  id: string;
  ownerId: string | null;
  status: HostVoiceJobStatus;
  profileId: string;
  controller: AbortController;
  createdAt: string;
  completedAt?: string;
  error?: string;
  segmentCount: number;
  segments: HostVoiceSegment[];
};

export class VoiceCallError extends Error {
  readonly status: number;
  readonly retryAfterSeconds?: number;

  constructor(status: number, message: string, options: { retryAfterSeconds?: number } = {}) {
    super(message);
    this.status = status;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

const hostVoiceJobs = new Map<string, HostVoiceJob>();
let activeHostRenders = 0;

function pruneHostVoiceJobs(now = Date.now()): void {
  for (const [id, job] of hostVoiceJobs) {
    if (
      job.status !== "pending" &&
      job.status !== "processing" &&
      job.completedAt &&
      now - Date.parse(job.completedAt) > HOST_VOICE_JOB_TTL_MS
    ) {
      hostVoiceJobs.delete(id);
    }
  }
}

export type HostVoiceReadiness =
  | { ready: true; workspace: string }
  | { ready: false; status: 409 | 503; reason: string };

export async function checkHostVoiceReadiness(): Promise<HostVoiceReadiness> {
  const unavailableReason = voiceWorkerUnavailableReason();
  if (unavailableReason) return { ready: false, status: 503, reason: unavailableReason };
  const config = getVoiceWorkerConfig();
  if (!config) {
    return {
      ready: false,
      status: 503,
      reason: "Local rendering is only enabled in the loopback-only desktop app.",
    };
  }
  const library = await readVoiceProfileLibrary(config.workspace);
  if (library.rebecca?.localStudioReference !== "verified") {
    return {
      ready: false,
      status: 409,
      reason:
        "Import the exact audited Rebecca source so the built-in voice runtime can register the local voice profile before rendering.",
    };
  }
  return { ready: true, workspace: config.workspace };
}

/**
 * Confirm that the configured local Studio workspace still contains the pinned
 * Rebecca profile. A stale reference is cleared so later readiness checks fail
 * closed until the operator re-imports the exact source.
 */
export async function verifyHostVoiceStudio(): Promise<HostVoiceReadiness> {
  const readiness = await checkHostVoiceReadiness();
  if (!readiness.ready) return readiness;
  try {
    const profile = (await runVoiceTask("profile_check", {
      profile_id: REBECCA_PROFILE_ID,
    })).result as { profile_id?: string; revision?: number };
    if (profile.profile_id !== REBECCA_PROFILE_ID || profile.revision !== 2) {
      await setRebeccaStudioReference(readiness.workspace, false);
      return {
        ready: false,
        status: 409,
        reason: "The registered local voice profile is no longer valid.",
      };
    }
    return readiness;
  } catch {
    return {
      ready: false,
      status: 503,
      reason: "The built-in voice runtime could not verify the local voice profile.",
    };
  }
}

export type SubmitHostVoiceJobInput = {
  /** `null` for bearer-token worker callers; the Clerk owner for the host bridge. */
  ownerId: string | null;
  selection: HostProfileSelection;
  chunks: string[];
  style?: string;
  rate?: number;
  seed?: number;
  steps?: 16 | 32;
};

export async function submitHostVoiceJob(input: SubmitHostVoiceJobInput): Promise<HostVoiceJob> {
  const { selection, chunks } = input;
  if (
    selection.profileId !== REBECCA_PROFILE_ID ||
    selection.revision !== 2 ||
    selection.sourceSha256 !== REBECCA_PROFILE_SHA256 ||
    selection.approved !== true
  ) {
    throw new VoiceCallError(
      409,
      "This independent source library has no verified registration for that profile.",
    );
  }
  if (
    chunks.length < 1 ||
    chunks.length > HOST_VOICE_MAX_SPEECH_SEGMENTS ||
    chunks.some((chunk) => chunk.length < 1 || chunk.length > HOST_VOICE_MAX_TEXT_CHARS)
  ) {
    throw new VoiceCallError(
      400,
      `Each spoken segment must contain 1 to ${HOST_VOICE_MAX_TEXT_CHARS} characters.`,
    );
  }

  const readiness = await verifyHostVoiceStudio();
  if (!readiness.ready) throw new VoiceCallError(readiness.status, readiness.reason);

  pruneHostVoiceJobs();
  if (activeHostRenders >= 1 || hostVoiceJobs.size >= HOST_VOICE_JOB_LIMIT) {
    throw new VoiceCallError(
      429,
      "The local voice worker is busy or its bounded job list is full.",
      { retryAfterSeconds: 2 },
    );
  }

  const job: HostVoiceJob = {
    id: `call_${randomUUID().replaceAll("-", "")}`,
    ownerId: input.ownerId,
    status: "pending",
    profileId: selection.profileId,
    controller: new AbortController(),
    createdAt: new Date().toISOString(),
    segmentCount: chunks.length,
    segments: [],
  };
  hostVoiceJobs.set(job.id, job);
  activeHostRenders += 1;
  // Let the 202 response report the initial `pending` state, then start work.
  setImmediate(() => {
    void processHostVoiceJob(job, chunks, input);
  });
  return job;
}

async function processHostVoiceJob(
  job: HostVoiceJob,
  chunks: string[],
  input: SubmitHostVoiceJobInput,
): Promise<void> {
  job.status = "processing";
  try {
    for (const text of chunks) {
      if (job.controller.signal.aborted) {
        throw new Error("Local voice task canceled.");
      }
      const reply = await runVoiceTask(
        "generate",
        {
          pid: job.profileId,
          text,
          style: input.style ?? "neutral",
          rate: input.rate ?? 1,
          seed: input.seed ?? 20261012,
          steps: input.steps ?? 32,
          language: "en",
          engine: "auto",
        },
        job.controller.signal,
      );
      const audit = reply.result as Record<string, unknown> & {
        id?: string;
        profile_id?: string;
        generation_performed?: boolean;
        status?: string;
        files?: Array<{ name?: string; sha256?: string; bytes?: number }>;
        duration_seconds?: number;
      };
      const integrity = evaluateVoiceGenerationAudit(audit, {
        profileId: job.profileId,
        text,
      });
      const generationId = audit.id;
      const expectedHash = audit.files?.find((file) => file.name === "generated.wav")?.sha256;
      if (
        !integrity.integrityPassed ||
        !generationId ||
        !/^gen_[a-f0-9]{16}$/.test(generationId) ||
        audit.generation_performed !== true ||
        audit.status !== "ready_for_listening_review" ||
        !expectedHash ||
        !/^[a-f0-9]{64}$/.test(expectedHash)
      ) {
        throw new Error("The local generation audit or audio provenance check failed.");
      }
      const audio = await readVerifiedVoiceAudio(generationId, expectedHash);
      const expectedBytes = audit.files?.find((file) => file.name === "generated.wav")?.bytes;
      if (expectedBytes !== audio.length) {
        throw new Error("Generated WAV length did not match its audit.");
      }
      const audioSha256 = createHash("sha256").update(audio).digest("hex");
      if (audioSha256 !== expectedHash) {
        throw new Error("Generated WAV checksum did not match its audit.");
      }
      job.segments.push({
        generationId,
        audioSha256,
        audioBytes: audio.length,
        durationSeconds: audit.duration_seconds ?? null,
      });
    }
    job.status = job.controller.signal.aborted ? "canceled" : "completed";
  } catch (error) {
    if (job.controller.signal.aborted) {
      job.status = "canceled";
    } else {
      job.status = "failed";
      job.error = error instanceof Error
        ? error.message.slice(0, 300)
        : "Local synthesis failed; no external fallback was used.";
    }
  } finally {
    job.completedAt = new Date().toISOString();
    activeHostRenders = Math.max(0, activeHostRenders - 1);
  }
}

export function getHostVoiceJob(jobId: string): HostVoiceJob | undefined {
  pruneHostVoiceJobs();
  return hostVoiceJobs.get(jobId);
}

export function cancelHostVoiceJob(job: HostVoiceJob): "canceling" | HostVoiceJobStatus {
  if (job.status === "pending" || job.status === "processing") {
    job.controller.abort();
    return "canceling";
  }
  return job.status;
}

export async function readHostVoiceJobAudio(job: HostVoiceJob, index: number): Promise<Buffer> {
  if (job.status !== "completed") throw new Error("Host voice job is not completed.");
  const segment = job.segments[index];
  if (!segment) throw new Error("Host voice segment was not found.");
  const audio = await readVerifiedVoiceAudio(segment.generationId, segment.audioSha256);
  const digest = createHash("sha256").update(audio).digest("hex");
  if (digest !== segment.audioSha256) throw new Error("Host voice audio checksum mismatch.");
  return audio;
}

function lastChunkBreak(piece: string, limit: number): number {
  const slice = piece.slice(0, limit);
  const whitespace = Math.max(slice.lastIndexOf(" "), slice.lastIndexOf("\t"));
  return whitespace > limit / 2 ? whitespace : limit;
}

/**
 * Split a completed ENGRAM reply into bounded synthesis utterances. The worker
 * accepts at most 800 characters per job; long replies are spoken in order up
 * to a bounded segment count, and the caller is told when text was left out.
 */
export function splitHostSpeechText(text: string): { chunks: string[]; truncated: boolean } {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return { chunks: [], truncated: false };

  const sentences = normalized.match(/[^.!?…]+[.!?…]+(?:\s+|$)|[^.!?…]+$/g) ?? [normalized];
  const pieces: string[] = [];
  for (const raw of sentences) {
    let piece = raw.trim();
    while (piece.length > HOST_VOICE_MAX_TEXT_CHARS) {
      const cut = lastChunkBreak(piece, HOST_VOICE_MAX_TEXT_CHARS);
      const head = piece.slice(0, cut).trim();
      if (head) pieces.push(head);
      piece = piece.slice(cut).trim();
    }
    if (piece) pieces.push(piece);
  }

  const chunks: string[] = [];
  let current = "";
  for (const piece of pieces) {
    const candidate = current ? `${current} ${piece}` : piece;
    if (candidate.length <= HOST_VOICE_MAX_TEXT_CHARS) {
      current = candidate;
    } else {
      if (current) chunks.push(current);
      current = piece;
    }
  }
  if (current) chunks.push(current);
  const truncated = chunks.length > HOST_VOICE_MAX_SPEECH_SEGMENTS;
  return { chunks: chunks.slice(0, HOST_VOICE_MAX_SPEECH_SEGMENTS), truncated };
}
