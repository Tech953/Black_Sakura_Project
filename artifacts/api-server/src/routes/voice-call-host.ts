import { Router, type Request, type Response } from "express";
import { and, eq } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  engramVoiceBindingsTable,
  engramVoiceProfileImportsTable,
  messages,
} from "@workspace/db/schema";
import { loadOwnedConversation, loadOwnedEngram } from "../lib/account-bootstrap";
import { PROFILE, TARGET_ID } from "../lib/task902-binding-policy";
import {
  REBECCA_PROFILE_ID,
  REBECCA_PROFILE_SHA256,
} from "../lib/voice-profile-library";
import {
  cancelHostVoiceJob,
  getHostVoiceJob,
  PINNED_REBECCA_SELECTION,
  readHostVoiceJobAudio,
  splitHostSpeechText,
  submitHostVoiceJob,
  verifyHostVoiceStudio,
  VoiceCallError,
} from "../lib/voice-call-jobs";

/**
 * Authenticated host bridge for the ENGRAM live-call page.
 *
 * The browser never sends a profile ID, owner ID, or ENGRAM ID. This router
 * resolves the signed-in account's approved Task #902 binding, reads the saved
 * assistant reply from that account's writable Rebecca continuation, and only
 * then submits the pinned Rebecca profile to the local loopback voice worker.
 * Playback URLs are scoped to the owning Clerk account.
 */
const router = Router();
const PRIVATE_CACHE = "private, no-store";

type ApprovedBinding =
  | { ok: true; engramId: number }
  | { ok: false; status: 409; reason: string };

async function resolveApprovedHostBinding(ownerId: string): Promise<ApprovedBinding> {
  const [binding] = await db
    .select({
      engramId: engramVoiceBindingsTable.engramId,
      ownerId: engramVoiceBindingsTable.ownerId,
    })
    .from(engramVoiceBindingsTable)
    .where(and(
      eq(engramVoiceBindingsTable.engramId, TARGET_ID),
      eq(engramVoiceBindingsTable.ownerId, ownerId),
    ))
    .limit(1);
  if (!binding) {
    return {
      ok: false,
      status: 409,
      reason:
        "No approved Rebecca voice binding exists for this account. Complete the authenticated Task #902 import and binding first.",
    };
  }
  const [source] = await db
    .select({
      profileId: engramVoiceProfileImportsTable.profileId,
      profileRevision: engramVoiceProfileImportsTable.profileRevision,
      schemaVersion: engramVoiceProfileImportsTable.schemaVersion,
      sourceSha256: engramVoiceProfileImportsTable.sourceSha256,
    })
    .from(engramVoiceProfileImportsTable)
    .where(eq(engramVoiceProfileImportsTable.ownerId, ownerId))
    .limit(1);
  if (
    !source ||
    source.profileId !== PROFILE.profileId ||
    source.profileRevision !== PROFILE.profileRevision ||
    source.schemaVersion !== PROFILE.schemaVersion ||
    source.sourceSha256 !== PROFILE.sourceSha256
  ) {
    return {
      ok: false,
      status: 409,
      reason: "The imported voice profile metadata does not match the audited Rebecca source.",
    };
  }
  const engram = await loadOwnedEngram(binding.engramId, ownerId);
  if (
    !engram ||
    engram.isArchival !== false ||
    engram.slug !== "rebecca" ||
    engram.name !== "Rebecca"
  ) {
    return {
      ok: false,
      status: 409,
      reason: "The bound ENGRAM is not this account's writable Rebecca continuation.",
    };
  }
  return { ok: true, engramId: binding.engramId };
}

function requireOwner(req: Request, res: Response): string | null {
  if (!req.userId) {
    res.status(401).json({ error: "Unauthorized" });
    return null;
  }
  return req.userId;
}

function sendVoiceCallError(req: Request, res: Response, error: unknown): void {
  if (error instanceof VoiceCallError) {
    if (error.retryAfterSeconds) res.setHeader("Retry-After", String(error.retryAfterSeconds));
    res.status(error.status).json({ error: error.message });
    return;
  }
  req.log.error({ err: error }, "host voice bridge request failed");
  res.status(503).json({ error: "The local voice bridge is unavailable." });
}

function publicJob(job: NonNullable<ReturnType<typeof getHostVoiceJob>>) {
  return {
    jobId: job.id,
    status: job.status,
    createdAt: job.createdAt,
    completedAt: job.completedAt ?? null,
    error: job.error ?? null,
    segmentCount: job.segmentCount,
    segments: job.segments.map((segment, index) => ({
      index,
      generationId: segment.generationId,
      audioSha256: segment.audioSha256,
      durationSeconds: segment.durationSeconds,
      audioUrl: `/api/voice-call/host/jobs/${job.id}/audio/${index}`,
    })),
    humanListeningReview: "pending",
    automaticallyApproved: false,
  };
}

router.get("/voice-call/host/status", async (req, res): Promise<void> => {
  res.setHeader("Cache-Control", PRIVATE_CACHE);
  const ownerId = requireOwner(req, res);
  if (!ownerId) return;
  try {
    const binding = await resolveApprovedHostBinding(ownerId);
    if (!binding.ok) {
      res.json({
        speechReady: false,
        localOnly: true,
        engramId: null,
        profileId: REBECCA_PROFILE_ID,
        revision: 2,
        reason: binding.reason,
        humanListeningReview: "pending",
        automaticallyApproved: false,
      });
      return;
    }
    const readiness = await verifyHostVoiceStudio();
    if (!readiness.ready) {
      res.json({
        speechReady: false,
        localOnly: true,
        engramId: binding.engramId,
        profileId: REBECCA_PROFILE_ID,
        revision: 2,
        reason: readiness.reason,
        humanListeningReview: "pending",
        automaticallyApproved: false,
      });
      return;
    }
    res.json({
      speechReady: true,
      localOnly: true,
      engramId: binding.engramId,
      profileId: REBECCA_PROFILE_ID,
      revision: 2,
      reason: "The approved local Rebecca voice is ready. Human listening review remains pending.",
      humanListeningReview: "pending",
      automaticallyApproved: false,
    });
  } catch (error) {
    req.log.error({ err: error }, "host voice status failed");
    res.json({
      speechReady: false,
      localOnly: true,
      engramId: null,
      reason: "The local voice bridge status could not be checked.",
      humanListeningReview: "pending",
      automaticallyApproved: false,
    });
  }
});

router.post("/voice-call/host/jobs", async (req, res): Promise<void> => {
  res.setHeader("Cache-Control", PRIVATE_CACHE);
  const ownerId = requireOwner(req, res);
  if (!ownerId) return;
  const body = req.body;
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).sort().join(",") !== "conversationId,messageId"
  ) {
    res.status(400).json({ error: "Send the saved conversation ID and assistant message ID." });
    return;
  }
  const { conversationId, messageId } = body as Record<string, unknown>;
  if (
    typeof conversationId !== "number" ||
    !Number.isSafeInteger(conversationId) ||
    conversationId < 1 ||
    typeof messageId !== "number" ||
    !Number.isSafeInteger(messageId) ||
    messageId < 1
  ) {
    res.status(400).json({ error: "Send the saved conversation ID and assistant message ID." });
    return;
  }
  try {
    const binding = await resolveApprovedHostBinding(ownerId);
    if (!binding.ok) {
      res.status(binding.status).json({ error: binding.reason });
      return;
    }
    const conversation = await loadOwnedConversation(conversationId, ownerId);
    if (
      !conversation ||
      conversation.archivedAt ||
      conversation.engramId !== binding.engramId
    ) {
      res.status(404).json({
        error: "This conversation is not the authorized Rebecca continuation conversation.",
      });
      return;
    }
    const [message] = await db
      .select({
        id: messages.id,
        conversationId: messages.conversationId,
        role: messages.role,
        content: messages.content,
        speakerEngramId: messages.speakerEngramId,
      })
      .from(messages)
      .where(and(
        eq(messages.id, messageId),
        eq(messages.conversationId, conversation.id),
      ))
      .limit(1);
    if (
      !message ||
      message.role !== "assistant" ||
      message.speakerEngramId !== binding.engramId
    ) {
      res.status(404).json({ error: "The completed ENGRAM reply was not found in this conversation." });
      return;
    }
    const { chunks, truncated } = splitHostSpeechText(message.content);
    if (!chunks.length) {
      res.status(400).json({ error: "The reply has no speakable text." });
      return;
    }
    const job = await submitHostVoiceJob({
      ownerId,
      selection: PINNED_REBECCA_SELECTION,
      chunks,
    });
    res.status(202).json({
      jobId: job.id,
      status: job.status,
      createdAt: job.createdAt,
      segmentCount: job.segmentCount,
      truncated,
      profileId: REBECCA_PROFILE_ID,
      revision: 2,
      sourceSha256: REBECCA_PROFILE_SHA256,
    });
  } catch (error) {
    sendVoiceCallError(req, res, error);
  }
});

router.get("/voice-call/host/jobs/:jobId", (req, res): void => {
  res.setHeader("Cache-Control", PRIVATE_CACHE);
  const ownerId = requireOwner(req, res);
  if (!ownerId) return;
  const id = req.params.jobId;
  const job = typeof id === "string" ? getHostVoiceJob(id) : undefined;
  if (!job || job.ownerId !== ownerId) {
    res.status(404).json({
      error: "Local voice job not found. Jobs are held in memory and are lost when the API process restarts.",
    });
    return;
  }
  res.json(publicJob(job));
});

router.post("/voice-call/host/jobs/:jobId/cancel", (req, res): void => {
  res.setHeader("Cache-Control", PRIVATE_CACHE);
  const ownerId = requireOwner(req, res);
  if (!ownerId) return;
  const id = req.params.jobId;
  const job = typeof id === "string" ? getHostVoiceJob(id) : undefined;
  if (!job || job.ownerId !== ownerId) {
    res.status(404).json({ error: "Local voice job not found." });
    return;
  }
  const status = cancelHostVoiceJob(job);
  if (status === "canceling") {
    res.json({
      jobId: job.id,
      status,
      semantics:
        "The isolated Python worker is terminated. A native inference kernel may not stop until the operating system terminates that process.",
    });
    return;
  }
  if (status === "canceled") {
    res.json({ jobId: job.id, status });
    return;
  }
  res.status(409).json({
    error: "A completed or failed job cannot be canceled.",
    jobId: job.id,
    status,
  });
});

router.get("/voice-call/host/jobs/:jobId/audio/:index", async (req, res): Promise<void> => {
  res.setHeader("Cache-Control", PRIVATE_CACHE);
  const ownerId = requireOwner(req, res);
  if (!ownerId) return;
  const id = req.params.jobId;
  const job = typeof id === "string" ? getHostVoiceJob(id) : undefined;
  if (!job || job.ownerId !== ownerId) {
    res.status(404).json({ error: "Verified audio is not available for this local job." });
    return;
  }
  const index = Number(req.params.index);
  if (!Number.isInteger(index) || index < 0 || index >= job.segments.length) {
    res.status(404).json({ error: "Verified audio is not available for this local job." });
    return;
  }
  try {
    const audio = await readHostVoiceJobAudio(job, index);
    res.setHeader("Content-Type", "audio/wav");
    res.setHeader("Content-Length", audio.length);
    res.setHeader("Cache-Control", PRIVATE_CACHE);
    res.setHeader("Content-Disposition", 'inline; filename="voice-call.wav"');
    res.send(audio);
  } catch {
    res.status(410).json({ error: "Saved audio failed its local provenance check." });
  }
});

export default router;
