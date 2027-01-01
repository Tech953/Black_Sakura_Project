import express, { Router, type Request, type Response } from "express";
import { timingSafeEqual } from "node:crypto";
import {
  getVoiceWorkerConfig,
  runVoiceTask,
  voiceWorkerUnavailableReason,
} from "../lib/voice-worker";
import {
  cancelHostVoiceJob,
  getHostVoiceJob,
  readHostVoiceJobAudio,
  submitHostVoiceJob,
  VoiceCallError,
  type HostProfileSelection,
} from "../lib/voice-call-jobs";
import {
  readVoiceProfileLibrary,
  REBECCA_PROFILE_ID,
  REBECCA_PROFILE_SHA256,
  setRebeccaStudioReference,
  stageCrewDraftSource,
  stageRebeccaSource,
} from "../lib/voice-profile-library";

const router = Router();

const TRANSCRIPTION_LANGUAGES = [
  "auto", "en", "es", "fr", "de", "pt", "it", "ru", "ja", "ko", "zh-Hans", "ar", "hi",
] as const;
let activeTranscriptions = 0;
const MAX_ACTIVE_TRANSCRIPTIONS = 1;

type ParsedHostJob = {
  selection: HostProfileSelection;
  text: string;
  style: string;
  rate: number;
  seed: number;
  steps: 16 | 32;
};

/** Strictly validate the server-to-server host job body; unknown fields are rejected. */
function parseHostJobBody(body: unknown): { ok: true; value: ParsedHostJob } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Send a JSON host voice job body." };
  }
  const value = body as Record<string, unknown>;
  const allowedKeys = new Set(["profileSelection", "text", "style", "rate", "seed", "steps"]);
  if (Object.keys(value).some((key) => !allowedKeys.has(key))) {
    return { ok: false, error: "The host voice job body contains unsupported fields." };
  }
  const selection = value.profileSelection;
  if (!selection || typeof selection !== "object" || Array.isArray(selection)) {
    return { ok: false, error: "An approved profileSelection is required." };
  }
  const profile = selection as Record<string, unknown>;
  if (
    Object.keys(profile).sort().join(",") !== "approved,profileId,revision,sourceSha256" ||
    typeof profile.profileId !== "string" ||
    !/^voice_[a-f0-9]{16}$/.test(profile.profileId) ||
    typeof profile.revision !== "number" ||
    !Number.isInteger(profile.revision) ||
    profile.revision < 1 ||
    typeof profile.sourceSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(profile.sourceSha256) ||
    profile.approved !== true
  ) {
    return { ok: false, error: "The host profileSelection must assert one approved local Studio profile." };
  }
  if (typeof value.text !== "string") {
    return { ok: false, error: "Spoken text is required." };
  }
  const text = value.text.trim();
  if (!text || text.length > 800) {
    return { ok: false, error: "Spoken text must contain 1 to 800 characters." };
  }
  const style = value.style === undefined ? "neutral" : value.style;
  if (typeof style !== "string" || !style.trim() || style.trim().length > 80) {
    return { ok: false, error: "Style must be a short non-empty string." };
  }
  const rate = value.rate === undefined ? 1 : value.rate;
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0.5 || rate > 1.5) {
    return { ok: false, error: "Rate must be between 0.5 and 1.5." };
  }
  const seed = value.seed === undefined ? 20261012 : value.seed;
  if (typeof seed !== "number" || !Number.isInteger(seed) || seed < 0 || seed > 2147483647) {
    return { ok: false, error: "Seed must be a non-negative 32-bit integer." };
  }
  const steps = value.steps === undefined ? 32 : value.steps;
  if (steps !== 16 && steps !== 32) {
    return { ok: false, error: "Steps must be 16 or 32." };
  }
  return {
    ok: true,
    value: {
      selection: {
        profileId: profile.profileId,
        revision: profile.revision,
        sourceSha256: profile.sourceSha256,
        approved: true,
      },
      text,
      style: style.trim(),
      rate,
      seed,
      steps,
    },
  };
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

function sendVoiceCallError(res: Response, error: unknown): void {
  if (error instanceof VoiceCallError) {
    if (error.retryAfterSeconds) res.setHeader("Retry-After", String(error.retryAfterSeconds));
    res.status(error.status).json({ error: error.message });
    return;
  }
  res.status(503).json({ error: "The local voice render could not be queued." });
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
      engine: "f5+generic",
      reason: "Built-in voice runtime health check passed. A successful render still requires listening review.",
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
        engine: "f5-vocos+generic",
        profileBound: false,
        profileSelection: "The authenticated host bridge supplies its already-authorized local Studio profile ID.",
        asynchronous: true,
        ...(!runtimeReady ? { reason: "The local runtime failed its offline integrity check." } : {}),
      },
      audio: result.audio ?? null,
      languages: result.languages ?? [...TRANSCRIPTION_LANGUAGES],
      inputStreaming: result.input_streaming === true,
      processing: result.processing ?? "Local capability details unavailable.",
      cancellation: {
        transcription: "Abort the HTTP request to stop its local worker.",
        synthesis: "Host render jobs terminate their isolated worker process when canceled.",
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
  const parsed = parseHostJobBody(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  try {
    const job = await submitHostVoiceJob({
      ownerId: null,
      selection: parsed.value.selection,
      chunks: [parsed.value.text],
      style: parsed.value.style,
      rate: parsed.value.rate,
      seed: parsed.value.seed,
      steps: parsed.value.steps,
    });
    res.status(202).json({ jobId: job.id, status: job.status, createdAt: job.createdAt });
  } catch (error) {
    sendVoiceCallError(res, error);
  }
});

router.get("/voice-call/jobs/:jobId", (req, res): void => {
  if (!isAuthorizedChioHostRequest(req)) {
    res.status(403).json({ error: "Host voice jobs require the authenticated Ch-IO service on loopback." });
    return;
  }
  const id = req.params.jobId;
  const job = typeof id === "string" ? getHostVoiceJob(id) : undefined;
  if (!job || job.ownerId !== null) {
    res.status(404).json({ error: "Local voice job not found. Jobs are held in memory and are lost when the API process restarts." });
    return;
  }
  const segment = job.status === "completed" ? job.segments[0] : undefined;
  res.json({
    jobId: job.id,
    profileId: job.profileId,
    status: job.status,
    createdAt: job.createdAt,
    completedAt: job.completedAt ?? null,
    error: job.error ?? null,
    result: segment ? {
      generationId: segment.generationId,
      audioSha256: segment.audioSha256,
      audioBytes: segment.audioBytes,
      durationSeconds: segment.durationSeconds,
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
  const job = typeof id === "string" ? getHostVoiceJob(id) : undefined;
  if (!job || job.ownerId !== null) {
    res.status(404).json({ error: "Local voice job not found." });
    return;
  }
  const status = cancelHostVoiceJob(job);
  if (status === "canceling") {
    res.json({
      jobId: job.id,
      status,
      semantics: "The isolated Python worker is terminated. A native inference kernel may not stop until the operating system terminates that process.",
    });
    return;
  }
  if (status === "canceled") {
    res.json({ jobId: job.id, status });
    return;
  }
  res.status(409).json({ error: "A completed or failed job cannot be canceled.", jobId: job.id, status });
});

router.get("/voice-call/jobs/:jobId/audio", async (req, res): Promise<void> => {
  if (!isAuthorizedChioHostRequest(req)) {
    res.status(403).json({ error: "Host voice audio requires the authenticated Ch-IO service on loopback." });
    return;
  }
  const id = req.params.jobId;
  const job = typeof id === "string" ? getHostVoiceJob(id) : undefined;
  if (!job || job.ownerId !== null || job.status !== "completed" || !job.segments.length) {
    res.status(404).json({ error: "Verified audio is not available for this local job." });
    return;
  }
  try {
    const audio = await readHostVoiceJobAudio(job, 0);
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
        referenceReason = "The built-in voice runtime registered the matching profile ID and revision.";
      } else {
        verification = await setRebeccaStudioReference(config.workspace, false);
        referenceReason = "The local voice profile did not match the required profile ID and revision.";
      }
    } catch {
      await setRebeccaStudioReference(config.workspace, false).catch(() => undefined);
      referenceReason = "The built-in voice runtime is unavailable; the source is staged, not registered.";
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
    const language = req.header("x-transcription-language") ?? "auto";
    if (!(TRANSCRIPTION_LANGUAGES as readonly string[]).includes(language)) {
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
        language,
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

export default router;
