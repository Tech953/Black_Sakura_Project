import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const mocks = vi.hoisted(() => ({
  workerUnavailable: vi.fn<() => string | null>(),
  workerConfig: vi.fn<() => { workspace: string } | null>(),
  runWorker: vi.fn(),
  readAudio: vi.fn(),
  readLibrary: vi.fn(),
  setReference: vi.fn(),
}));

vi.hoisted(() => {
  process.env.ENGRAM_DB_DRIVER = "pglite";
  delete process.env.PGLITE_DATA_DIR;
});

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
  setRebeccaStudioReference: mocks.setReference,
  stageRebeccaSource: vi.fn(),
  stageCrewDraftSource: vi.fn(),
}));

import {
  closeDb,
  db,
  ensureDatabaseReady,
  accountsTable,
  conversations,
  engramVoiceBindingsTable as bindings,
  engramVoiceProfileImportsTable as imports,
  engramsTable,
  messages,
} from "@workspace/db";
import voiceCallHostRouter from "./voice-call-host";
import { PROFILE, TARGET_ID, SYSTEM_OWNER } from "../lib/task902-binding-policy";

const OWNER = "live-call-owner";
const OTHER = "live-call-other";
const expectedProfile = "voice_57373fea79f3473e";
let server: Server;
let base: string;
let conversationId: number;
let assistantMessageId: number;
let userMessageId: number;
let archivedConversationId: number;
let otherEngramConversationId: number;

async function fixtureEngram(
  id: number,
  ownerId: string,
  overrides: Partial<typeof engramsTable.$inferInsert> = {},
) {
  await db.insert(engramsTable).values({
    id,
    ownerId,
    slug: "rebecca",
    name: "Rebecca",
    title: "Fixture",
    symbol: "R",
    origin: "Fixture only",
    voiceProfile: { speechStyle: "original", formatting: "plain", vocabulary: [], sampleLines: [], narrationStyle: "original" },
    emotionalBaseline: { valence: 0, arousal: 0, volatility: 0, mood: "steady" },
    environmentAnchor: { name: "fixture", description: "fixture", locations: [], items: [], ambient: "quiet" },
    memorySeed: { relationship: "fixture", facts: ["unchanged"], summary: "fixture" },
    guardrails: { framing: "fixture", boundaries: [] },
    drives: [],
    focusThemes: [],
    ...overrides,
  });
}

function send(url: string, method: string, owner: string | null = OWNER, body?: unknown) {
  const headers: Record<string, string> = {};
  if (owner) headers["x-test-owner"] = owner;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return fetch(base + url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function approveBinding() {
  await db.insert(imports).values({ ownerId: OWNER, ...PROFILE });
  await db.insert(bindings).values({ engramId: TARGET_ID, ownerId: OWNER });
}

beforeAll(async () => {
  await ensureDatabaseReady({ seed: false });
  const app = express();
  app.use(express.json({ limit: "2mb" }));
  app.use((req, _res, next) => {
    req.userId = req.get("x-test-owner") ?? undefined;
    next();
  });
  app.use("/api", voiceCallHostRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
}, 60_000);

afterAll(async () => {
  if (server) await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  await closeDb();
});

beforeEach(async () => {
  vi.clearAllMocks();
  await db.delete(bindings);
  await db.delete(imports);
  await db.delete(messages);
  await db.delete(conversations);
  await db.delete(engramsTable);
  await db.insert(accountsTable).values([{ id: OWNER }, { id: OTHER }, { id: SYSTEM_OWNER }]).onConflictDoNothing();
  await fixtureEngram(TARGET_ID, OWNER);
  await fixtureEngram(581, OTHER);
  await fixtureEngram(582, OWNER, { slug: "other-rebecca-fixture", name: "Other" });

  const [conversation] = await db.insert(conversations).values({
    ownerId: OWNER,
    title: "Voice conversation · fixture",
    mode: "companion",
    engramId: TARGET_ID,
  }).returning({ id: conversations.id });
  conversationId = conversation!.id;
  const [assistant] = await db.insert(messages).values({
    conversationId,
    role: "assistant",
    content: "Easy, choom. Local reply fixture.",
    speakerEngramId: TARGET_ID,
  }).returning({ id: messages.id });
  assistantMessageId = assistant!.id;
  const [userMessage] = await db.insert(messages).values({
    conversationId,
    role: "user",
    content: "Hello from the microphone.",
  }).returning({ id: messages.id });
  userMessageId = userMessage!.id;
  const [archived] = await db.insert(conversations).values({
    ownerId: OWNER,
    title: "Voice conversation · archived",
    mode: "companion",
    engramId: TARGET_ID,
    archivedAt: new Date(),
  }).returning({ id: conversations.id });
  archivedConversationId = archived!.id;
  const [otherConversation] = await db.insert(conversations).values({
    ownerId: OWNER,
    title: "Other persona conversation",
    mode: "companion",
    engramId: 582,
  }).returning({ id: conversations.id });
  otherEngramConversationId = otherConversation!.id;

  mocks.workerUnavailable.mockReturnValue(null);
  mocks.workerConfig.mockReturnValue({ workspace: "/tmp/live-call-workspace" });
  mocks.readLibrary.mockResolvedValue({
    rebecca: { localStudioReference: "verified" },
    crewDrafts: [],
  });
  mocks.setReference.mockResolvedValue({ localStudioReference: "pending" });
  mocks.readAudio.mockResolvedValue(Buffer.from("RIFF-live-audio-fixture"));
  mocks.runWorker.mockImplementation(async (operation: string, args: { text?: string; pid?: string }) => {
    if (operation === "profile_check") {
      return { result: { profile_id: expectedProfile, revision: 2 } };
    }
    const bytes = Buffer.from("RIFF-live-audio-fixture");
    return {
      result: {
        id: "gen_0123456789abcdef",
        profile_id: args.pid,
        status: "ready_for_listening_review",
        generation_performed: true,
        duration_seconds: 1.25,
        sample_rate_hz: 24000,
        spoken_text: args.text,
        files: [{
          name: "generated.wav",
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes: bytes.length,
        }],
      },
    };
  });
});

describe("authenticated live-call host bridge", () => {
  it("requires an authenticated account", async () => {
    const status = await send("/voice-call/host/status", "GET", null);
    expect(status.status).toBe(401);
    const job = await send("/voice-call/host/jobs", "POST", null, {
      conversationId,
      messageId: assistantMessageId,
    });
    expect(job.status).toBe(401);
  });

  it("reports speechReady false until the account has an approved binding", async () => {
    const before = await send("/voice-call/host/status", "GET");
    const beforeBody = await before.json() as { speechReady: boolean; engramId: number | null; reason: string };
    expect(before.status).toBe(200);
    expect(beforeBody.speechReady).toBe(false);
    expect(beforeBody.engramId).toBeNull();
    expect(beforeBody.reason).toMatch(/No approved Rebecca voice binding/);

    await approveBinding();
    const after = await send("/voice-call/host/status", "GET");
    const afterBody = await after.json() as { speechReady: boolean; engramId: number; localOnly: boolean; profileId: string; revision: number };
    expect(afterBody).toMatchObject({
      speechReady: true,
      localOnly: true,
      engramId: TARGET_ID,
      profileId: expectedProfile,
      revision: 2,
    });
  });

  it("fails closed when the local Studio runtime is unavailable or unverified", async () => {
    await approveBinding();
    mocks.workerUnavailable.mockReturnValue("Install Voice Profile Studio 3.0 for this Windows user, then restart ENGRAM.");
    const missing = await send("/voice-call/host/status", "GET");
    expect((await missing.json() as { speechReady: boolean; reason: string }).speechReady).toBe(false);

    mocks.workerUnavailable.mockReturnValue(null);
    mocks.readLibrary.mockResolvedValue({ rebecca: null, crewDrafts: [] });
    const unverified = await send("/voice-call/host/status", "GET");
    const body = await unverified.json() as { speechReady: boolean; reason: string };
    expect(body.speechReady).toBe(false);
    expect(body.reason).toMatch(/exact audited Rebecca source/);

    const job = await send("/voice-call/host/jobs", "POST", OWNER, {
      conversationId,
      messageId: assistantMessageId,
    });
    expect(job.status).toBe(409);
    expect(mocks.runWorker).not.toHaveBeenCalled();
  });

  it("rejects conversations and messages that are not the approved continuation reply", async () => {
    await approveBinding();
    const userTurn = await send("/voice-call/host/jobs", "POST", OWNER, {
      conversationId,
      messageId: userMessageId,
    });
    expect(userTurn.status).toBe(404);
    const archived = await send("/voice-call/host/jobs", "POST", OWNER, {
      conversationId: archivedConversationId,
      messageId: assistantMessageId,
    });
    expect(archived.status).toBe(404);
    const wrongEngram = await send("/voice-call/host/jobs", "POST", OWNER, {
      conversationId: otherEngramConversationId,
      messageId: assistantMessageId,
    });
    expect(wrongEngram.status).toBe(404);
    const otherAccount = await send("/voice-call/host/jobs", "POST", OTHER, {
      conversationId,
      messageId: assistantMessageId,
    });
    expect(otherAccount.status).toBe(409);
    expect(mocks.runWorker).not.toHaveBeenCalled();
  });

  it("renders the saved assistant reply with the pinned profile and serves owner-scoped verified audio", async () => {
    await approveBinding();
    const created = await send("/voice-call/host/jobs", "POST", OWNER, {
      conversationId,
      messageId: assistantMessageId,
    });
    const createdBody = await created.json() as { jobId: string; segmentCount: number; profileId: string; revision: number };
    expect(created.status).toBe(202);
    expect(createdBody).toMatchObject({
      segmentCount: 1,
      profileId: expectedProfile,
      revision: 2,
    });
    const generateCall = mocks.runWorker.mock.calls.find(([operation]) => operation === "generate");
    expect(generateCall?.[1]).toMatchObject({
      pid: expectedProfile,
      text: "Easy, choom. Local reply fixture.",
    });

    let job: {
      status: string;
      segments: Array<{ audioUrl: string; audioSha256: string }>;
    } = { status: "pending", segments: [] };
    for (let attempt = 0; attempt < 20 && job.status !== "completed"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const polled = await send(`/voice-call/host/jobs/${createdBody.jobId}`, "GET");
      job = await polled.json() as typeof job;
    }
    expect(job.status).toBe("completed");
    expect(job.segments).toHaveLength(1);

    const audioPath = job.segments[0]!.audioUrl.replace(/^\/api/, "");
    const otherAudio = await send(audioPath, "GET", OTHER);
    expect(otherAudio.status).toBe(404);
    const audio = await send(audioPath, "GET", OWNER);
    expect(audio.status).toBe(200);
    expect(Buffer.from(await audio.arrayBuffer())).toEqual(Buffer.from("RIFF-live-audio-fixture"));
  });

  it("rejects client-supplied profile or owner claims", async () => {
    await approveBinding();
    const response = await send("/voice-call/host/jobs", "POST", OWNER, {
      conversationId,
      messageId: assistantMessageId,
      profileId: "voice_aaaaaaaaaaaaaaaa",
      ownerId: OTHER,
    });
    expect(response.status).toBe(400);
    expect(mocks.runWorker).not.toHaveBeenCalled();
  });
});
