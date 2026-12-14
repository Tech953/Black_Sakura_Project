import express, { Router, type Request } from "express";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { db } from "@workspace/db";
import { engramsTable, type VoiceProfileBinding } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import {
  getVoiceWorkerConfig,
  readVerifiedVoiceAudio,
  runVoiceTask,
  voiceWorkerUnavailableReason,
} from "../lib/voice-worker";
import { evaluateVoiceGenerationAudit } from "../lib/voice-generation-audit";
import {
  cancelPendingVoiceRenderJob,
  createVoiceRenderJob,
  listCompletedVoiceRenderJobs,
  loadCompletedVoiceRenderByGeneration,
  loadVoiceRenderJob,
} from "../lib/voice-render-store";
import {
  readVoiceProfileLibrary,
  REBECCA_PROFILE_ID,
  REBECCA_PROFILE_SHA256,
  setRebeccaStudioReference,
  stageCrewDraftSource,
  stageRebeccaSource,
} from "../lib/voice-profile-library";

const router = Router();
const renderRequestSchema = z.object({
  text: z.string().trim().min(1).max(800),
});
const hostProfileSelectionSchema = z.object({
  profileId: z.string().regex(/^voice_[a-f0-9]{16}$/),
  revision: z.number().int().positive(),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  approved: z.literal(true),
}).strict();

const TRANSCRIPTION_LANGUAGES = [
  "auto", "en", "es", "fr", "de", "pt", "it", "ru", "ja", "ko", "zh-Hans", "ar", "hi",
] as const;
let activeTranscriptions = 0;
const MAX_ACTIVE_TRANSCRIPTIONS = 1;
const MAX_HOST_RENDER_JOBS = 8;
type HostRenderJob = {
  id: string;
  status: "pending" | "processing" | "completed" | "failed" | "canceled";
  profileId: string;
  controller: AbortController;
  createdAt: string;
  completedAt?: string;
  error?: string;
  generationId?: string;
  audioSha256?: string;
  durationSeconds?: number | null;
  audioBytes?: number;
  audit?: Record<string, unknown>;
};
const hostRenderJobs = new Map<string, HostRenderJob>();
let activeHostRenders = 0;
const HOST_RENDER_JOB_TTL_MS = 60 * 60 * 1000;

function pruneHostRenderJobs(now = Date.now()): void {
  for (const [id, job] of hostRenderJobs) {
    if (job.status !== "pending" && job.status !== "processing" &&
        job.completedAt && now - Date.parse(job.completedAt) > HOST_RENDER_JOB_TTL_MS) {
      hostRenderJobs.delete(id);
    }
  }
}

export function isLoopbackVoiceRequest(req: Request): boolean {
  if (process.env.HOST !== "127.0.0.1" || process.env.VOICE_STUDIO_LOCAL_ONLY !== "1")
    return false;
  const address = req.socket.remoteAddress ?? "";
  if (!(address === "127.0.0.1" || address === "::1" || address.startsWith("::ffff:127.")))
    return false;
  const hostHeader = req.headers.host;
  if (hostHeader) {
    try {
      const hostname = new URL(`http://${hostHeader}`).hostname.toLowerCase();
      if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(hostname)) return false;
    } catch {
      return false;
    }
  }
  const origin = req.headers.origin;
  if (origin) {
    try {
      const parsed = new URL(origin);
      if (!["http:", "https:"].includes(parsed.protocol) ||
          !["127.0.0.1", "localhost", "[::1]", "::1"].includes(parsed.hostname.toLowerCase())) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function isAuthorizedChioHostRequest(req: Request): boolean {
  if (!isLoopbackVoiceRequest(req)) return false;
  const configuredToken = process.env.CHIO_VOICE_HOST_TOKEN;
  const authorization = req.headers.authorization;
  if (!configuredToken || configuredToken.length < 32 || !authorization?.startsWith("Bearer "))
    return false;
  const suppliedToken = authorization.slice("Bearer ".length);
  const expected = Buffer.from(configuredToken);
  const supplied = Buffer.from(suppliedToken);
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

function isLoopbackRequest(req: Request): boolean {
  return isLoopbackVoiceRequest(req);
}

function pcmWavError(audio: Buffer): string | null {
  if (audio.length < 44 || audio.toString("ascii", 0, 4) !== "RIFF" ||
      audio.toString("ascii", 8, 12) !== "WAVE") {
    return "Send a valid WAV audio segment using mono 16-bit PCM at 16 kHz.";
  }
  let offset = 12;
  let format: { encoding: number; channels: number; rate: number; bits: number; blockAlign: number } | null = null;
  let dataBytes: number | null = null;
  while (offset + 8 <= audio.length) {
    const chunkId = audio.toString("ascii", offset, offset + 4);
    const chunkBytes = audio.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + chunkBytes;
    if (chunkEnd > audio.length) return "WAV chunk length exceeds the uploaded audio.";
    if (chunkId === "fmt ") {
      if (chunkBytes < 16) return "WAV format chunk is incomplete.";
      format = {
        encoding: audio.readUInt16LE(chunkStart),
        channels: audio.readUInt16LE(chunkStart + 2),
        rate: audio.readUInt32LE(chunkStart + 4),
        blockAlign: audio.readUInt16LE(chunkStart + 12),
        bits: audio.readUInt16LE(chunkStart + 14),
      };
    } else if (chunkId === "data") {
      dataBytes = chunkBytes;
    }
    offset = chunkEnd + (chunkBytes % 2);
  }
  if (!format || dataBytes === null) return "WAV must contain format and data chunks.";
  if (format.encoding !== 1 || format.channels !== 1 || format.rate !== 16000 ||
      format.bits !== 16 || format.blockAlign !== 2) {
    return "Audio must be mono signed 16-bit PCM at 16 kHz.";
  }
  if (dataBytes < 2 || dataBytes > 480_000 * 2) {
    return "Audio duration must be between one sample and 30 seconds.";
  }
  return null;
}

router.get("/voice-profile-worker/status", async (req, res): Promise<void> => {
  if (!isLoopbackRequest(req)) {
    res.json({
      available: false,
      reason: "The local renderer is only accessible from the loopback desktop app.",
      renderVerified: false,
    });
    return;
  }
  const unavailableReason = voiceWorkerUnavailableReason();
  if (unavailableReason) {
    res.json({ available: false, reason: unavailableReason, renderVerified: false });
    return;
  }
  try {
    const health = (await runVoiceTask("health")).result as {
      passed?: boolean;
      offline?: boolean;
    };
    if (health?.passed !== true || health.offline !== true) {
      res.json({
        available: false,
        reason: "The local runtime did not pass its offline asset-integrity check.",
        renderVerified: false,
      });
      return;
    }
    res.json({
      available: true,
      engine: "f5",
      reason: "Local worker health check passed. A successful render still requires listening review.",
      renderVerified: false,
    });
  } catch (error) {
    req.log.warn({ err: error }, "local voice worker health check failed");
    res.json({
      available: false,
      reason: "The local voice runtime failed its health check.",
      renderVerified: false,
    });
  }
});

router.get("/voice-call/capabilities", async (req, res): Promise<void> => {
  if (!isLoopbackRequest(req)) {
    res.status(403).json({ error: "Live voice capabilities are only available from the loopback desktop app." });
    return;
  }
  const unavailableReason = voiceWorkerUnavailableReason();
  if (unavailableReason) {
    res.json({
      protocolVersion: "1.0.0",
      localOnly: true,
      noExternalFallback: true,
      transcription: { available: false, reason: unavailableReason },
      synthesis: { available: false, engine: "f5", reason: unavailableReason },
    });
    return;
  }
  try {
    const result = (await runVoiceTask("capabilities")).result as {
      runtime?: { passed?: boolean; offline?: boolean };
      transcription?: { available?: boolean; engine?: string; reason?: string | null };
      audio?: Record<string, unknown>;
      languages?: string[];
      input_streaming?: boolean;
      processing?: string;
    };
    const runtimeReady = result.runtime?.passed === true && result.runtime.offline === true;
    const transcriptionReady = runtimeReady && result.transcription?.available === true;
    res.json({
      protocolVersion: "1.0.0",
      localOnly: true,
      noExternalFallback: true,
      transcription: {
        ...(result.transcription ?? {}),
        available: transcriptionReady,
        ...(!runtimeReady ? { reason: "The local runtime failed its offline integrity check." } : {}),
      },
      synthesis: {
        available: runtimeReady,
        engine: "f5-vocos",
        profileBound: false,
        profileSelection: "The authenticated Ch-IO host supplies its already-authorized local Studio profile ID.",
        asynchronous: true,
        ...(!runtimeReady ? { reason: "The local runtime failed its offline integrity check." } : {}),
      },
      audio: result.audio ?? null,
      languages: result.languages ?? [...TRANSCRIPTION_LANGUAGES],
      inputStreaming: result.input_streaming === true,
      processing: result.processing ?? "Local capability details unavailable.",
      cancellation: {
        transcription: "Abort the HTTP request to stop its local worker.",
        synthesis: "Host render jobs can terminate their isolated worker process; existing ENGRAM-bound jobs cancel only while pending.",
      },
      liveCall: {
        streamingAudio: false,
        partialTranscripts: false,
        utteranceBoundaries: "Caller supplies completed bounded utterances.",
        persistentSession: false,
      },
    });
  } catch {
    res.status(503).json({
      protocolVersion: "1.0.0",
      localOnly: true,
      noExternalFallback: true,
      transcription: { available: false, reason: "The local ASR capability check failed." },
      synthesis: { available: false, engine: "f5", reason: "The local renderer capability check failed." },
    });
  }
});

router.post("/voice-call/jobs", async (req, res): Promise<void> => {
  if (!isAuthorizedChioHostRequest(req)) {
    res.status(403).json({ error: "Host voice jobs require the authenticated Ch-IO service on loopback." });
    return;
  }
  const unavailableReason = voiceWorkerUnavailableReason();
  if (unavailableReason) {
    res.status(503).json({ error: unavailableReason, source: "local-only" });
    return;
  }
  const parsed = z.object({
    profileSelection: hostProfileSelectionSchema,
    text: z.string().trim().min(1).max(800),
    style: z.string().trim().min(1).max(80).default("neutral"),
    rate: z.number().min(0.5).max(1.5).default(1),
    seed: z.number().int().min(0).max(2147483647).default(20261012),
    steps: z.union([z.literal(16), z.literal(32)]).default(32),
  }).strict().safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const selection = parsed.data.profileSelection;
  if (selection.profileId !== REBECCA_PROFILE_ID ||
      selection.revision !== 2 ||
      selection.sourceSha256 !== REBECCA_PROFILE_SHA256) {
    res.status(409).json({ error: "This independent source library has no verified registration for that profile." });
    return;
  }
  pruneHostRenderJobs();
  if (activeHostRenders >= 1 || hostRenderJobs.size >= MAX_HOST_RENDER_JOBS) {
    res.setHeader("Retry-After", "2");
    res.status(429).json({ error: "The local voice worker is busy or its bounded job list is full." });
    return;
  }
  const config = getVoiceWorkerConfig();
  if (!config) {
    res.status(503).json({ error: voiceWorkerUnavailableReason() });
    return;
  }
  const library = await readVoiceProfileLibrary(config.workspace);
  if (library.rebecca?.localStudioReference !== "verified") {
    res.status(409).json({ error: "Import the exact audited source and verify its local Studio profile before rendering." });
    return;
  }
  try {
    const profile = (await runVoiceTask("profile_check", {
      profile_id: selection.profileId,
    })).result as { profile_id?: string; revision?: number };
    if (profile.profile_id !== REBECCA_PROFILE_ID || profile.revision !== 2) {
      await setRebeccaStudioReference(config.workspace, false);
      res.status(409).json({ error: "The registered local Studio profile reference is no longer valid." });
      return;
    }
  } catch {
    res.status(503).json({ error: "The local Studio profile reference could not be verified." });
    return;
  }

  const id = `call_${randomUUID().replaceAll("-", "")}`;
  const job: HostRenderJob = {
    id,
    status: "pending",
    profileId: selection.profileId,
    controller: new AbortController(),
    createdAt: new Date().toISOString(),
  };
  hostRenderJobs.set(id, job);
  activeHostRenders += 1;
  res.status(202).json({ jobId: id, status: job.status, createdAt: job.createdAt });

  void (async () => {
    job.status = "processing";
    try {
      const reply = await runVoiceTask("generate", {
        pid: selection.profileId,
        text: parsed.data.text,
        style: parsed.data.style,
        rate: parsed.data.rate,
        seed: parsed.data.seed,
        steps: parsed.data.steps,
        language: "en",
        engine: "f5",
      }, job.controller.signal);
      const audit = reply.result as Record<string, unknown> & {
        id?: string;
        profile_id?: string;
        generation_performed?: boolean;
        status?: string;
        files?: Array<{ name?: string; sha256?: string; bytes?: number }>;
        duration_seconds?: number;
      };
      const integrity = evaluateVoiceGenerationAudit(audit, {
        profileId: selection.profileId,
        text: parsed.data.text,
      });
      const generationId = audit.id;
      const expectedHash = audit.files?.find((file) => file.name === "generated.wav")?.sha256;
      if (!integrity.integrityPassed || !generationId || !/^gen_[a-f0-9]{16}$/.test(generationId) ||
          audit.generation_performed !== true || audit.status !== "ready_for_listening_review" ||
          !expectedHash || !/^[a-f0-9]{64}$/.test(expectedHash)) {
        throw new Error("The local generation audit or audio provenance check failed.");
      }
      const audio = await readVerifiedVoiceAudio(generationId, expectedHash);
      const expectedBytes = audit.files?.find((file) => file.name === "generated.wav")?.bytes;
      if (expectedBytes !== audio.length) throw new Error("Generated WAV length did not match its audit.");
      job.generationId = generationId;
      job.audioSha256 = createHash("sha256").update(audio).digest("hex");
      job.audioBytes = audio.length;
      job.durationSeconds = audit.duration_seconds ?? null;
      job.audit = audit;
      job.status = "completed";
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
  })();
});

router.get("/voice-call/jobs/:jobId", (req, res): void => {
  if (!isAuthorizedChioHostRequest(req)) {
    res.status(403).json({ error: "Host voice jobs require the authenticated Ch-IO service on loopback." });
    return;
  }
  const id = req.params.jobId;
  const job = typeof id === "string" ? hostRenderJobs.get(id) : undefined;
  if (!job) {
    res.status(404).json({ error: "Local voice job not found. Jobs are held in memory and are lost when the API process restarts." });
    return;
  }
  res.json({
    jobId: job.id,
    profileId: job.profileId,
    status: job.status,
    createdAt: job.createdAt,
    completedAt: job.completedAt ?? null,
    error: job.error ?? null,
    result: job.status === "completed" ? {
      generationId: job.generationId,
      audioSha256: job.audioSha256,
      audioBytes: job.audioBytes,
      durationSeconds: job.durationSeconds,
      audioUrl: `/api/voice-call/jobs/${job.id}/audio`,
      humanListeningReview: "pending",
      automaticallyApproved: false,
    } : null,
  });
});

router.post("/voice-call/jobs/:jobId/cancel", (req, res): void => {
  if (!isAuthorizedChioHostRequest(req)) {
    res.status(403).json({ error: "Host voice jobs require the authenticated Ch-IO service on loopback." });
    return;
  }
  const id = req.params.jobId;
  const job = typeof id === "string" ? hostRenderJobs.get(id) : undefined;
  if (!job) {
    res.status(404).json({ error: "Local voice job not found." });
    return;
  }
  if (job.status === "pending" || job.status === "processing") {
    job.controller.abort();
    res.json({
      jobId: job.id,
      status: "canceling",
      semantics: "The isolated Python worker is terminated. A native inference kernel may not stop until the operating system terminates that process.",
    });
    return;
  }
  if (job.status === "canceled") {
    res.json({ jobId: job.id, status: job.status });
    return;
  }
  res.status(409).json({ error: "A completed or failed job cannot be canceled.", jobId: job.id, status: job.status });
});

router.get("/voice-call/jobs/:jobId/audio", async (req, res): Promise<void> => {
  if (!isAuthorizedChioHostRequest(req)) {
    res.status(403).json({ error: "Host voice audio requires the authenticated Ch-IO service on loopback." });
    return;
  }
  const id = req.params.jobId;
  const job = typeof id === "string" ? hostRenderJobs.get(id) : undefined;
  if (!job || job.status !== "completed" || !job.generationId || !job.audioSha256) {
    res.status(404).json({ error: "Verified audio is not available for this local job." });
    return;
  }
  try {
    const audio = await readVerifiedVoiceAudio(job.generationId, job.audioSha256);
    res.setHeader("Content-Type", "audio/wav");
    res.setHeader("Content-Length", audio.length);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", 'inline; filename="voice-call.wav"');
    res.send(audio);
  } catch {
    res.status(410).json({ error: "Saved audio failed its local provenance check." });
  }
});

router.get("/voice-profile-worker/profile-library", async (req, res): Promise<void> => {
  if (!isLoopbackRequest(req)) {
    res.status(403).json({ error: "The local profile library is only available from the loopback desktop app." });
    return;
  }
  const config = getVoiceWorkerConfig();
  if (!config) {
    res.json({
      localOnly: true,
      available: false,
      reason: voiceWorkerUnavailableReason(),
      rebecca: null,
      crewDrafts: [],
    });
    return;
  }
  const library = await readVoiceProfileLibrary(config.workspace);
  let rebecca = library.rebecca;
  if (rebecca?.localStudioReference === "verified") {
    try {
      const result = (await runVoiceTask("profile_check", {
        profile_id: REBECCA_PROFILE_ID,
      })).result as { profile_id?: string; revision?: number };
      if (result.profile_id !== REBECCA_PROFILE_ID || result.revision !== 2) {
        rebecca = await setRebeccaStudioReference(config.workspace, false);
      }
    } catch {
      rebecca = await setRebeccaStudioReference(config.workspace, false).catch(() => ({
        ...rebecca!,
        localStudioReference: "pending" as const,
      }));
    }
  }
  res.json({ localOnly: true, available: true, ...library, rebecca });
});

router.post(
  "/voice-profile-worker/profile-library/rebecca/import",
  express.raw({ type: "application/octet-stream", limit: "512kb" }),
  async (req, res): Promise<void> => {
    if (!isLoopbackRequest(req)) {
      res.status(403).json({ error: "Profile import is only available from the loopback desktop app." });
      return;
    }
    const config = getVoiceWorkerConfig();
    if (!config) {
      res.status(503).json({
        error: voiceWorkerUnavailableReason(),
        staged: false,
        registered: false,
      });
      return;
    }
    if (!Buffer.isBuffer(req.body) || req.body.length < 2) {
      res.status(400).json({ error: "Upload the original Rebecca profile JSON as application/octet-stream." });
      return;
    }
    let verification;
    try {
      verification = await stageRebeccaSource(config.workspace, req.body);
    } catch (error) {
      res.status(422).json({
        error: error instanceof Error ? error.message : "Rebecca source verification failed.",
        expectedSha256: REBECCA_PROFILE_SHA256,
        registered: false,
      });
      return;
    }

    let localStudioReference: "verified" | "pending" = "pending";
    let referenceReason = "A local Studio profile check has not passed.";
    try {
      const result = (await runVoiceTask("profile_check", {
        profile_id: REBECCA_PROFILE_ID,
      })).result as { profile_id?: string; revision?: number };
      if (result.profile_id === REBECCA_PROFILE_ID && result.revision === 2) {
        verification = await setRebeccaStudioReference(config.workspace, true);
        localStudioReference = "verified";
        referenceReason = "The configured local Studio workspace contains the matching profile ID and revision.";
      } else {
        verification = await setRebeccaStudioReference(config.workspace, false);
        referenceReason = "The local Studio workspace did not contain the required profile ID and revision.";
      }
    } catch {
      await setRebeccaStudioReference(config.workspace, false).catch(() => undefined);
      referenceReason = "The local Studio reference could not be verified; the source is staged, not registered.";
    }
    res.status(localStudioReference === "verified" ? 201 : 202).json({
      staged: true,
      registered: localStudioReference === "verified",
      verification,
      referenceReason,
      bindingCreated: false,
    });
  },
);

router.post(
  "/voice-profile-worker/profile-library/crew-drafts",
  express.raw({ type: "application/octet-stream", limit: "512kb" }),
  async (req, res): Promise<void> => {
    if (!isLoopbackRequest(req)) {
      res.status(403).json({ error: "Draft staging is only available from the loopback desktop app." });
      return;
    }
    const config = getVoiceWorkerConfig();
    if (!config) {
      res.status(503).json({
        error: voiceWorkerUnavailableReason(),
        staged: false,
      });
      return;
    }
    if (!Buffer.isBuffer(req.body) || req.body.length < 1) {
      res.status(400).json({ error: "Upload the original crew Markdown as application/octet-stream." });
      return;
    }
    try {
      const result = await stageCrewDraftSource(config.workspace, req.body);
      res.status(201).json({ staged: true, bindingCreated: false, ...result });
    } catch (error) {
      res.status(422).json({
        error: error instanceof Error ? error.message : "Crew draft staging failed.",
        staged: false,
      });
    }
  },
);

router.post(
  "/voice-profile-worker/transcribe",
  express.raw({ type: "audio/wav", limit: "1mb" }),
  async (req, res): Promise<void> => {
    if (!isLoopbackRequest(req)) {
      res.status(403).json({ error: "Speech recognition is only available from the loopback desktop app." });
      return;
    }
    const language = z.enum(TRANSCRIPTION_LANGUAGES)
      .safeParse(req.header("x-transcription-language") ?? "auto");
    if (!language.success) {
      res.status(400).json({ error: "Unsupported transcription language." });
      return;
    }
    if (!Buffer.isBuffer(req.body)) {
      res.status(400).json({ error: "Send WAV bytes using mono 16-bit PCM at 16 kHz." });
      return;
    }
    const wavError = pcmWavError(req.body);
    if (wavError) {
      res.status(400).json({ error: wavError });
      return;
    }
    const unavailableReason = voiceWorkerUnavailableReason();
    if (unavailableReason) {
      res.status(503).json({ error: unavailableReason, recognitionAvailable: false });
      return;
    }
    if (activeTranscriptions >= MAX_ACTIVE_TRANSCRIPTIONS) {
      res.setHeader("Retry-After", "1");
      res.status(429).json({ error: "The local recognizer is busy; retry this utterance shortly." });
      return;
    }
    activeTranscriptions += 1;
    const controller = new AbortController();
    req.on("aborted", () => controller.abort());
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    try {
      const result = (await runVoiceTask("transcribe", {
        audio_base64: req.body.toString("base64"),
        language: language.data,
      }, controller.signal)).result as {
        text?: string;
        language?: string;
        duration_seconds?: number;
        processing_ms?: number;
        chunks?: Array<{ start?: number; end?: number; text?: string }>;
        engine?: string;
      };
      if (typeof result?.text !== "string" || !Array.isArray(result.chunks)) {
        res.status(502).json({ error: "The local recognizer returned an invalid result." });
        return;
      }
      res.json({
        text: result.text,
        language: result.language ?? null,
        durationSeconds: result.duration_seconds ?? null,
        processingMs: result.processing_ms ?? null,
        engine: result.engine ?? "faster-whisper-base",
        chunks: result.chunks,
        source: "local",
      });
    } catch (error) {
      req.log.warn({ err: error }, "local speech recognition failed");
      res.status(503).json({ error: "Local speech recognition is unavailable or failed; no external fallback was used." });
    } finally {
      activeTranscriptions -= 1;
    }
  },
);

router.post("/voice-profile-worker/render", async (req, res): Promise<void> => {
  if (!isLoopbackRequest(req)) {
    res.status(403).json({ error: "Voice rendering is only available from the loopback desktop app." });
    return;
  }
  const unavailableReason = voiceWorkerUnavailableReason();
  if (unavailableReason) {
    res.status(503).json({ error: unavailableReason, renderVerified: false });
    return;
  }
  const parsed = renderRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const engramId = Number(req.body?.engramId);
  if (!Number.isSafeInteger(engramId) || engramId < 1) {
    res.status(400).json({ error: "Invalid ENGRAM ID." });
    return;
  }

  const [engram] = await db
    .select({ id: engramsTable.id, voiceBinding: engramsTable.voiceBinding })
    .from(engramsTable)
    .where(eq(engramsTable.id, engramId));
  if (!engram) {
    res.status(404).json({ error: "ENGRAM not found." });
    return;
  }
  const binding = engram.voiceBinding as VoiceProfileBinding | null;
  if (!binding?.profileId || !/^voice_[a-f0-9]{16}$/.test(binding.profileId)) {
    res.status(409).json({
      error: "Bind a Voice Profile Studio profile with a valid local profile ID first.",
    });
    return;
  }

  const preferences: NonNullable<typeof binding.renderPreferences> =
    binding.renderPreferences ?? {};
  try {
    const job = await createVoiceRenderJob({
      engramId,
      profileId: binding.profileId,
      text: parsed.data.text,
      style: binding.selectedReferenceStyle || "neutral",
      rate: preferences.rate ?? 1,
      seed: preferences.seed ?? 20261012,
      steps: preferences.steps ?? 32,
    });
    res.status(202).json({ jobId: job.id, status: job.status, queuedAt: job.createdAt });
  } catch (error) {
    req.log.error({ err: error, engramId }, "local voice render could not be queued");
    res.status(503).json({ error: "The local voice render could not be queued." });
  }
});

router.get("/voice-profile-worker/jobs/:jobId", async (req, res): Promise<void> => {
  if (!isLoopbackRequest(req)) {
    res.status(403).json({ error: "Voice render jobs are only available from the loopback desktop app." });
    return;
  }
  const jobId = Number(req.params.jobId);
  if (!Number.isSafeInteger(jobId) || jobId < 1) {
    res.status(400).json({ error: "Invalid voice render job ID." });
    return;
  }
  const job = await loadVoiceRenderJob(jobId);
  if (!job) {
    res.status(404).json({ error: "Voice render job not found." });
    return;
  }
  res.json({
    jobId: job.id,
    engramId: job.engramId,
    status: job.status,
    error: job.error,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    result: job.status === "completed" && job.generationId && job.audioSha256
      ? {
          generationId: job.generationId,
          status: "ready_for_listening_review",
          durationSeconds: job.durationSeconds,
          audioSha256: job.audioSha256,
          audioUrl: `/api/voice-profile-worker/generations/${job.generationId}/audio?engramId=${job.engramId}`,
          wordCheck: job.wordCheck,
          generationAudit: job.generationAudit,
          humanReview: job.humanReview ?? {},
          automaticallyApproved: false,
        }
      : null,
  });
});

router.post("/voice-profile-worker/jobs/:jobId/cancel", async (req, res): Promise<void> => {
  if (!isLoopbackRequest(req)) {
    res.status(403).json({ error: "Voice render jobs are only available from the loopback desktop app." });
    return;
  }
  const jobId = Number(req.params.jobId);
  if (!Number.isSafeInteger(jobId) || jobId < 1) {
    res.status(400).json({ error: "Invalid voice render job ID." });
    return;
  }

  const canceled = await cancelPendingVoiceRenderJob(jobId);
  if (canceled) {
    res.json({ jobId: canceled.id, status: canceled.status });
    return;
  }
  const job = await loadVoiceRenderJob(jobId);
  if (!job) {
    res.status(404).json({ error: "Voice render job not found." });
    return;
  }
  if (job.status === "canceled") {
    res.json({ jobId: job.id, status: job.status });
    return;
  }
  res.status(409).json({
    error: job.status === "processing"
      ? "Synthesis has already started; this render can no longer be canceled."
      : "This render is already finished.",
    jobId: job.id,
    status: job.status,
  });
});

router.get("/voice-profile-worker/engrams/:engramId/renders", async (req, res): Promise<void> => {
  if (!isLoopbackRequest(req)) {
    res.status(403).json({ error: "Voice render history is only available from the loopback desktop app." });
    return;
  }
  const engramId = Number(req.params.engramId);
  if (!Number.isSafeInteger(engramId) || engramId < 1) {
    res.status(400).json({ error: "Invalid ENGRAM ID." });
    return;
  }
  const [engram] = await db.select({ id: engramsTable.id })
    .from(engramsTable)
    .where(eq(engramsTable.id, engramId));
  if (!engram) {
    res.status(404).json({ error: "ENGRAM not found." });
    return;
  }
  const jobs = await listCompletedVoiceRenderJobs(engramId);
  res.json(jobs.filter((job) => job.generationId && job.audioSha256).map((job) => ({
    generationId: job.generationId,
    status: "ready_for_listening_review",
    durationSeconds: job.durationSeconds,
    audioSha256: job.audioSha256,
    completedAt: job.completedAt,
    wordCheck: job.wordCheck,
    generationAudit: job.generationAudit,
    humanReview: job.humanReview ?? {},
    automaticallyApproved: false,
    audioUrl: `/api/voice-profile-worker/generations/${job.generationId}/audio?engramId=${job.engramId}`,
  })));
});

router.get(
  "/voice-profile-worker/generations/:generationId/audio",
  async (req, res): Promise<void> => {
    if (!isLoopbackRequest(req)) {
      res.status(403).json({ error: "Voice audio is only available from the loopback desktop app." });
      return;
    }
    const generationId = req.params.generationId;
    if (typeof generationId !== "string" || !/^gen_[a-f0-9]{16}$/.test(generationId)) {
      res.status(400).json({ error: "Invalid generation ID." });
      return;
    }
    const engramId = Number(req.query.engramId);
    if (!Number.isSafeInteger(engramId) || engramId < 1) {
      res.status(400).json({ error: "Invalid ENGRAM ID." });
      return;
    }
    const [engram] = await db
      .select({ voiceBinding: engramsTable.voiceBinding })
      .from(engramsTable)
      .where(eq(engramsTable.id, engramId));
    const binding = engram?.voiceBinding as
      | { lastRender?: { generationId?: string; audioSha256?: string } }
      | null;
    const historicalRender = await loadCompletedVoiceRenderByGeneration(engramId, generationId);
    const lastRender = binding?.lastRender;
    const expectedHash = historicalRender?.audioSha256
      ?? (lastRender?.generationId === generationId ? lastRender.audioSha256 : null);
    if (!expectedHash) {
      res.status(404).json({ error: "Verified audio was not found for this ENGRAM." });
      return;
    }
    try {
      const audio = await readVerifiedVoiceAudio(generationId, expectedHash);
      res.setHeader("Content-Type", "audio/wav");
      res.setHeader("Content-Length", audio.length);
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Disposition", "inline; filename=\"engram-voice.wav\"");
      res.send(audio);
    } catch (error) {
      req.log.warn({ err: error, engramId, generationId }, "verified voice audio unavailable");
      res.status(410).json({ error: "The saved audio failed its provenance check." });
    }
  },
);

router.put("/engrams/:id/voice-binding", async (req, res) => {
  res.status(410).json({
    error: "ENGRAM voice bindings are owned by the authenticated Ch-IO host and cannot be written by this companion service.",
  });
});

router.delete("/engrams/:id/voice-binding", async (req, res) => {
  res.status(410).json({
    error: "ENGRAM voice bindings are owned by the authenticated Ch-IO host and cannot be changed by this companion service.",
  });
});

export default router;
