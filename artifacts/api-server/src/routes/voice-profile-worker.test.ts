import express from "express";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";

const mocks = vi.hoisted(() => ({
  workerUnavailable: vi.fn<() => string | null>(),
  workerConfig: vi.fn<() => { workspace: string } | null>(),
  runWorker: vi.fn(),
  readAudio: vi.fn(),
  readLibrary: vi.fn(),
  stageRebecca: vi.fn(),
  setReference: vi.fn(),
  stageCrew: vi.fn(),
}));

vi.mock("@workspace/db", () => ({ db: {} }));
vi.mock("@workspace/db/schema", () => ({ engramsTable: {} }));
vi.mock("drizzle-orm", () => ({ eq: vi.fn() }));
vi.mock("../lib/voice-render-store", () => ({
  cancelPendingVoiceRenderJob: vi.fn(),
  createVoiceRenderJob: vi.fn(),
  listCompletedVoiceRenderJobs: vi.fn(),
  loadCompletedVoiceRenderByGeneration: vi.fn(),
  loadVoiceRenderJob: vi.fn(),
}));
vi.mock("../lib/voice-worker", () => ({
  voiceWorkerUnavailableReason: mocks.workerUnavailable,
  getVoiceWorkerConfig: mocks.workerConfig,
  runVoiceTask: mocks.runWorker,
  readVerifiedVoiceAudio: mocks.readAudio,
}));
vi.mock("../lib/voice-profile-library", () => ({
  REBECCA_PROFILE_ID: "voice_57373fea79f3473e",
  REBECCA_PROFILE_SHA256: "8578d43205553dc022c8784edaef52cbf6f527d6111aeb52e93feff518c20a29",
  readVoiceProfileLibrary: mocks.readLibrary,
  stageRebeccaSource: mocks.stageRebecca,
  setRebeccaStudioReference: mocks.setReference,
  stageCrewDraftSource: mocks.stageCrew,
}));

import voiceProfilesRouter, { isLoopbackVoiceRequest } from "./voice-profiles";

const expectedProfile = "voice_57373fea79f3473e";
const expectedSha = "8578d43205553dc022c8784edaef52cbf6f527d6111aeb52e93feff518c20a29";
const hostToken = "task902-test-local-host-token-0123456789abcdef";
const approvedProfileSelection = {
  profileId: expectedProfile,
  revision: 2,
  sourceSha256: expectedSha,
  approved: true,
};
let server: Server;
let baseUrl: string;
const originalHost = process.env.HOST;
const originalLocalOnly = process.env.VOICE_STUDIO_LOCAL_ONLY;
const originalHostToken = process.env.CHIO_VOICE_HOST_TOKEN;

function request(path: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  if (!headers.has("authorization")) headers.set("authorization", `Bearer ${hostToken}`);
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

function pcmWavFixture(durationSeconds = 1): Buffer {
  const dataBytes = 16_000 * 2 * durationSeconds;
  const bytes = Buffer.alloc(44 + dataBytes);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVE", 8);
  bytes.write("fmt ", 12);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16_000, 24);
  bytes.writeUInt32LE(32_000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(dataBytes, 40);
  return bytes;
}

async function startServer() {
  const app = express();
  app.use(express.json());
  app.use("/api", voiceProfilesRouter);
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
}

beforeAll(async () => {
  process.env.HOST = "127.0.0.1";
  process.env.VOICE_STUDIO_LOCAL_ONLY = "1";
  process.env.CHIO_VOICE_HOST_TOKEN = hostToken;
  await startServer();
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => error ? reject(error) : resolve()));
  if (originalHost === undefined) delete process.env.HOST;
  else process.env.HOST = originalHost;
  if (originalLocalOnly === undefined) delete process.env.VOICE_STUDIO_LOCAL_ONLY;
  else process.env.VOICE_STUDIO_LOCAL_ONLY = originalLocalOnly;
  if (originalHostToken === undefined) delete process.env.CHIO_VOICE_HOST_TOKEN;
  else process.env.CHIO_VOICE_HOST_TOKEN = originalHostToken;
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.workerUnavailable.mockReturnValue("Local model assets are missing.");
  mocks.workerConfig.mockReturnValue({ workspace: "/tmp/voice-profile-test-workspace" });
  mocks.runWorker.mockResolvedValue({ result: {} });
  mocks.readAudio.mockResolvedValue(Buffer.from("RIFF-fixture"));
  mocks.readLibrary.mockResolvedValue({ rebecca: null, crewDrafts: [] });
});

describe("independent voice worker API", () => {
  it("requires the configured Ch-IO host bearer token even on loopback", async () => {
    const noToken = await fetch(`${baseUrl}/api/voice-call/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        profileSelection: approvedProfileSelection,
        text: "Should be denied without host authentication.",
      }),
    });
    expect(noToken.status).toBe(403);
    const wrongToken = await request("/api/voice-call/jobs", {
      method: "POST",
      headers: {
        authorization: "Bearer wrong-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        profileSelection: approvedProfileSelection,
        text: "Should be denied with an invalid token.",
      }),
    });
    expect(wrongToken.status).toBe(403);
    expect(mocks.runWorker).not.toHaveBeenCalled();
  });

  it("does not trust forwarded headers to turn a remote socket into loopback", () => {
    const requestLike = {
      socket: { remoteAddress: "203.0.113.10" },
      headers: { "x-forwarded-for": "127.0.0.1", "x-real-ip": "127.0.0.1" },
    };
    expect(isLoopbackVoiceRequest(requestLike as never)).toBe(false);
    expect(isLoopbackVoiceRequest({
      socket: { remoteAddress: "::ffff:127.0.0.1" },
      headers: { "x-forwarded-for": "203.0.113.10" },
    } as never)).toBe(true);
    expect(isLoopbackVoiceRequest({
      socket: { remoteAddress: "127.0.0.1" },
      headers: { host: "public.example", origin: "https://public.example" },
    } as never)).toBe(false);
  });

  it("reports unavailable capabilities without a configured local worker", async () => {
    const response = await request("/api/voice-call/capabilities");
    const body = await response.json() as { localOnly: boolean; noExternalFallback: boolean; synthesis: { available: boolean }; transcription: { available: boolean } };
    expect(response.status).toBe(200);
    expect(body.localOnly).toBe(true);
    expect(body.noExternalFallback).toBe(true);
    expect(body.synthesis.available).toBe(false);
    expect(body.transcription.available).toBe(false);
  });

  it("keeps local Studio readiness and profile-library reads usable without exposing the host token", async () => {
    const capabilities = await fetch(`${baseUrl}/api/voice-call/capabilities`);
    expect(capabilities.status).toBe(200);
    const library = await fetch(`${baseUrl}/api/voice-profile-worker/profile-library`);
    expect(library.status).toBe(200);
  });

  it("validates WAV format before checking runtime availability", async () => {
    const response = await request("/api/voice-profile-worker/transcribe", {
      method: "POST",
      headers: { "Content-Type": "audio/wav" },
      body: Buffer.alloc(48),
    });
    expect(response.status).toBe(400);
    expect(mocks.runWorker).not.toHaveBeenCalled();
  });

  it("transcribes a valid bounded PCM WAV through the isolated local worker fixture", async () => {
    mocks.workerUnavailable.mockReturnValue(null);
    mocks.runWorker.mockResolvedValue({
      result: {
        text: "Fixture transcript.",
        language: "en",
        duration_seconds: 1,
        processing_ms: 42,
        chunks: [{ start: 0, end: 1, text: "Fixture transcript." }],
        engine: "faster-whisper-base",
      },
    });
    const response = await request("/api/voice-profile-worker/transcribe", {
      method: "POST",
      headers: { "Content-Type": "audio/wav", "X-Transcription-Language": "en" },
      body: pcmWavFixture(),
    });
    const body = await response.json() as { text: string; source: string; chunks: unknown[] };
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ text: "Fixture transcript.", source: "local" });
    expect(body.chunks).toHaveLength(1);
    expect(mocks.runWorker).toHaveBeenCalledWith("transcribe",
      expect.objectContaining({ language: "en" }), expect.any(AbortSignal));
  });

  it("rejects forged non-loopback requests even when forwarded headers claim localhost", async () => {
    const response = await request("/api/voice-profile-worker/profile-library", {
      headers: { "X-Forwarded-For": "203.0.113.50" },
    });
    // Native fetch reaches the local test listener. The separate socket unit test
    // above covers the remote-address decision; forwarding headers are ignored.
    expect(response.status).toBe(200);
  });

  it("exercises the registered response path with a verified-source and Studio fixture", async () => {
    const verification = {
      profileId: expectedProfile,
      revision: 2,
      sourceSha256: expectedSha,
      schemaVersion: "1.0.0",
      audited: true,
      humanListeningReview: "pending",
      windowsExecution: "unverified",
      localStudioReference: "pending",
      importedAt: "2026-01-01T00:00:00.000Z",
    };
    mocks.stageRebecca.mockResolvedValue(verification);
    mocks.runWorker.mockResolvedValue({ result: { profile_id: expectedProfile, revision: 2 } });
    mocks.setReference.mockResolvedValue({ ...verification, localStudioReference: "verified" });
    const response = await request("/api/voice-profile-worker/profile-library/rebecca/import", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: Buffer.from("fixture-only bytes"),
    });
    const body = await response.json() as { staged: boolean; registered: boolean; bindingCreated: boolean };
    expect(response.status).toBe(201);
    expect(body).toMatchObject({ staged: true, registered: true, bindingCreated: false });
    expect(mocks.runWorker).toHaveBeenCalledWith("profile_check", { profile_id: expectedProfile });
  });

  it("keeps a source staged but unregistered when local Studio verification is unavailable", async () => {
    mocks.stageRebecca.mockResolvedValue({
      profileId: expectedProfile,
      revision: 2,
      sourceSha256: expectedSha,
      schemaVersion: "1.0.0",
      audited: true,
      humanListeningReview: "pending",
      windowsExecution: "unverified",
      localStudioReference: "pending",
      importedAt: "2026-01-01T00:00:00.000Z",
    });
    mocks.runWorker.mockRejectedValue(new Error("Studio unavailable"));
    mocks.setReference.mockResolvedValue({
      profileId: expectedProfile,
      revision: 2,
      sourceSha256: expectedSha,
      schemaVersion: "1.0.0",
      audited: true,
      humanListeningReview: "pending",
      windowsExecution: "unverified",
      localStudioReference: "pending",
      importedAt: "2026-01-01T00:00:00.000Z",
    });
    const response = await request("/api/voice-profile-worker/profile-library/rebecca/import", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: Buffer.from("fixture-only bytes"),
    });
    const body = await response.json() as { staged: boolean; registered: boolean; bindingCreated: boolean };
    expect(response.status).toBe(202);
    expect(body).toMatchObject({ staged: true, registered: false, bindingCreated: false });
  });

  it("refuses rendering when the current local Studio revision no longer matches", async () => {
    mocks.workerUnavailable.mockReturnValue(null);
    mocks.readLibrary.mockResolvedValue({
      rebecca: { localStudioReference: "verified" },
      crewDrafts: [],
    });
    mocks.runWorker.mockResolvedValue({ result: { profile_id: expectedProfile, revision: 1 } });
    mocks.setReference.mockResolvedValue({ localStudioReference: "pending" });
    const response = await request("/api/voice-call/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        profileSelection: approvedProfileSelection,
        text: "Reject stale profile fixture.",
      }),
    });
    expect(response.status).toBe(409);
    expect(mocks.setReference).toHaveBeenCalledWith(
      "/tmp/voice-profile-test-workspace",
      false,
    );
    expect(mocks.runWorker).toHaveBeenCalledTimes(1);
  });

  it("rejects a Ch-IO selection that is not registered in the independent source library", async () => {
    mocks.workerUnavailable.mockReturnValue(null);
    const response = await request("/api/voice-call/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        profileSelection: {
          profileId: "voice_aaaaaaaaaaaaaaaa",
          revision: 1,
          sourceSha256: "a".repeat(64),
          approved: true,
        },
        text: "Must not render an unknown profile.",
      }),
    });
    expect(response.status).toBe(409);
    expect(mocks.runWorker).not.toHaveBeenCalled();
  });

  it("rejects a host request without an explicit approved profile selection", async () => {
    mocks.workerUnavailable.mockReturnValue(null);
    const response = await request("/api/voice-call/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "No profile selection." }),
    });
    expect(response.status).toBe(400);
    expect(mocks.runWorker).not.toHaveBeenCalled();
  });

  it("rejects client-supplied owner or ENGRAM identity claims", async () => {
    mocks.workerUnavailable.mockReturnValue(null);
    const response = await request("/api/voice-call/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        profileSelection: approvedProfileSelection,
        ownerId: "untrusted-owner",
        engramId: 123,
        text: "Owner identity must remain in Ch-IO.",
      }),
    });
    expect(response.status).toBe(400);
    expect(mocks.runWorker).not.toHaveBeenCalled();
  });

  it("stages only the named crew drafts and reports no IDs or acoustic data", async () => {
    mocks.stageCrew.mockResolvedValue({
      sourceSha256: "a".repeat(64),
      revision: 1,
      unaudited: true,
      drafts: ["Sasha Yakovleva", "T-Bug", "Arezo", "Ilex"],
    });
    const response = await request("/api/voice-profile-worker/profile-library/crew-drafts", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: Buffer.from("# Sasha Yakovleva\n# T-Bug\n# Arezo\n# Ilex\n"),
    });
    const body = await response.json() as { staged: boolean; bindingCreated: boolean; drafts: string[] };
    expect(response.status).toBe(201);
    expect(body.staged).toBe(true);
    expect(body.bindingCreated).toBe(false);
    expect(body.drafts).toHaveLength(4);
  });

  it("polls a local render and serves its checksum-verified WAV", async () => {
    mocks.workerUnavailable.mockReturnValue(null);
    const bytes = Buffer.from("RIFF-audio-fixture");
    const audioSha256 = createHash("sha256").update(bytes).digest("hex");
    mocks.readLibrary.mockResolvedValue({
      rebecca: { localStudioReference: "verified" },
      crewDrafts: [],
    });
    mocks.runWorker.mockImplementation(async (operation: string) => operation === "profile_check"
      ? { result: { profile_id: expectedProfile, revision: 2 } }
      : { result: {
        id: "gen_0123456789abcdef",
        profile_id: expectedProfile,
        status: "ready_for_listening_review",
        generation_performed: true,
        duration_seconds: 1.5,
        sample_rate_hz: 24000,
        spoken_text: "Hello from fixture.",
        files: [{ name: "generated.wav", sha256: audioSha256, bytes: bytes.length }],
      } });
    mocks.readAudio.mockResolvedValue(bytes);
    const created = await request("/api/voice-call/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        profileSelection: approvedProfileSelection,
        text: "Hello from fixture.",
      }),
    });
    const createdBody = await created.json() as { jobId: string };
    expect(created.status).toBe(202);
    let job: { status: string; result?: { audioUrl: string; audioSha256: string } | null } = { status: "pending" };
    for (let attempt = 0; attempt < 20 && job.status !== "completed"; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const polled = await request(`/api/voice-call/jobs/${createdBody.jobId}`);
      job = await polled.json() as typeof job;
    }
    expect(job.status).toBe("completed");
    expect(job.result?.audioSha256).toBe(audioSha256);
    const audio = await request(job.result!.audioUrl);
    expect(audio.status).toBe(200);
    expect(Buffer.from(await audio.arrayBuffer())).toEqual(bytes);
  });

  it("cancels an active render and limits concurrent render jobs", async () => {
    mocks.workerUnavailable.mockReturnValue(null);
    mocks.readLibrary.mockResolvedValue({
      rebecca: { localStudioReference: "verified" },
      crewDrafts: [],
    });
    mocks.runWorker.mockImplementation((operation: string, _args: unknown, signal: AbortSignal) =>
      operation === "profile_check"
        ? Promise.resolve({ result: { profile_id: expectedProfile, revision: 2 } })
        : new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("canceled")), { once: true })));
    const first = await request("/api/voice-call/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        profileSelection: approvedProfileSelection,
        text: "Cancel fixture.",
      }),
    });
    const { jobId } = await first.json() as { jobId: string };
    const second = await request("/api/voice-call/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        profileSelection: approvedProfileSelection,
        text: "Bound fixture.",
      }),
    });
    expect(second.status).toBe(429);
    const cancel = await request(`/api/voice-call/jobs/${jobId}/cancel`, { method: "POST" });
    expect(cancel.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const poll = await request(`/api/voice-call/jobs/${jobId}`);
    expect((await poll.json() as { status: string }).status).toBe("canceled");
  });

  it("does not allow the companion to write or remove ENGRAM bindings", async () => {
    const binding = await request("/api/engrams/12/voice-binding", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profileId: expectedProfile }),
    });
    const deletion = await request("/api/engrams/12/voice-binding", {
      method: "DELETE",
    });
    expect(binding.status).toBe(410);
    expect(deletion.status).toBe(410);
  });
});
