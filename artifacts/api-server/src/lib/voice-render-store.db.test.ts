import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

vi.hoisted(() => {
  process.env.ENGRAM_DB_DRIVER = "pglite";
  delete process.env.PGLITE_DATA_DIR;
});

import {
  closeDb,
  db,
  ensureDatabaseReady,
  engramsTable,
  voiceRenderJobsTable,
} from "@workspace/db";
import {
  cancelPendingVoiceRenderJob,
  claimVoiceRenderJob,
  createVoiceRenderJob,
  listCompletedVoiceRenderJobs,
  loadCompletedVoiceRenderByGeneration,
  loadVoiceRenderJob,
  recoverStuckVoiceRenderJobs,
} from "./voice-render-store";

const ready = ensureDatabaseReady({ seed: false });
let sequence = 0;

beforeEach(async () => {
  await ready;
  await db.delete(voiceRenderJobsTable);
  await db.delete(engramsTable);
});

afterAll(async () => {
  await closeDb();
});

async function insertEngram(): Promise<number> {
  const id = ++sequence;
  const [row] = await db.insert(engramsTable).values({
    slug: `voice-render-${id}`,
    name: `Voice Render ${id}`,
    title: "Test",
    symbol: "V",
    origin: "test",
    voiceProfile: { speechStyle: "", formatting: "", vocabulary: [], sampleLines: [], narrationStyle: "" },
    emotionalBaseline: { valence: 0, arousal: 0, volatility: 0, mood: "" },
    environmentAnchor: { name: "", description: "", locations: [], items: [], ambient: "" },
    memorySeed: { relationship: "", facts: [], summary: "" },
    guardrails: { framing: "", boundaries: [] },
    drives: [],
    focusThemes: [],
  }).returning({ id: engramsTable.id });
  return row.id;
}

describe("durable voice render queue", () => {
  it("persists queued requests and claims them once in FIFO order", async () => {
    const engramId = await insertEngram();
    const first = await createVoiceRenderJob({
      engramId, profileId: "voice_0123456789abcdef", text: "First line",
      style: "neutral", rate: 1, seed: 11, steps: 32,
    });
    await createVoiceRenderJob({
      engramId, profileId: "voice_0123456789abcdef", text: "Second line",
      style: "neutral", rate: 1, seed: 12, steps: 16,
    });

    expect((await loadVoiceRenderJob(first.id))?.status).toBe("pending");
    const claimed = await claimVoiceRenderJob();
    expect(claimed?.id).toBe(first.id);
    expect(claimed?.status).toBe("processing");
    expect(claimed?.startedAt).toBeInstanceOf(Date);
  });

  it("marks a processing job interrupted after the stale timeout", async () => {
    const engramId = await insertEngram();
    const job = await createVoiceRenderJob({
      engramId, profileId: "voice_0123456789abcdef", text: "Long line",
      style: "neutral", rate: 1, seed: 13, steps: 32,
    });
    await claimVoiceRenderJob();
    await db.update(voiceRenderJobsTable).set({
      startedAt: new Date(Date.now() - 10 * 60_000),
    });

    expect(await recoverStuckVoiceRenderJobs(7 * 60_000)).toBe(1);
    const recovered = await loadVoiceRenderJob(job.id);
    expect(recovered?.status).toBe("failed");
    expect(recovered?.error).toContain("interrupted");
  });

  it("cancels only pending jobs and leaves them out of the worker queue", async () => {
    const engramId = await insertEngram();
    const canceledJob = await createVoiceRenderJob({
      engramId, profileId: "voice_0123456789abcdef", text: "Cancel me",
      style: "neutral", rate: 1, seed: 14, steps: 32,
    });
    const queuedJob = await createVoiceRenderJob({
      engramId, profileId: "voice_0123456789abcdef", text: "Keep me",
      style: "neutral", rate: 1, seed: 15, steps: 32,
    });

    expect((await cancelPendingVoiceRenderJob(canceledJob.id))?.status).toBe("canceled");
    expect(await cancelPendingVoiceRenderJob(canceledJob.id)).toBeUndefined();
    expect((await claimVoiceRenderJob())?.id).toBe(queuedJob.id);
  });

  it("lists only completed renders for the requested ENGRAM with their audit hashes", async () => {
    const engramId = await insertEngram();
    const otherEngramId = await insertEngram();
    const job = await createVoiceRenderJob({
      engramId, profileId: "voice_0123456789abcdef", text: "Reviewed later",
      style: "neutral", rate: 1, seed: 16, steps: 32,
    });
    await db.update(voiceRenderJobsTable).set({
      status: "completed",
      generationId: "gen_0123456789abcdef",
      audioSha256: "a".repeat(64),
      completedAt: new Date(),
    }).where(eq(voiceRenderJobsTable.id, job.id));
    await createVoiceRenderJob({
      engramId, profileId: "voice_0123456789abcdef", text: "Still queued",
      style: "neutral", rate: 1, seed: 17, steps: 32,
    });
    const otherJob = await createVoiceRenderJob({
      engramId: otherEngramId, profileId: "voice_0123456789abcdef", text: "Other persona",
      style: "neutral", rate: 1, seed: 18, steps: 32,
    });
    await db.update(voiceRenderJobsTable).set({
      status: "completed",
      generationId: "gen_fedcba9876543210",
      audioSha256: "b".repeat(64),
      completedAt: new Date(),
    }).where(eq(voiceRenderJobsTable.id, otherJob.id));

    const history = await listCompletedVoiceRenderJobs(engramId);
    expect(history.map((item) => item.id)).toEqual([job.id]);
    expect(history[0].audioSha256).toBe("a".repeat(64));
    expect((await loadCompletedVoiceRenderByGeneration(engramId, "gen_0123456789abcdef"))?.id).toBe(job.id);
    expect(await loadCompletedVoiceRenderByGeneration(engramId, "gen_fedcba9876543210")).toBeUndefined();
  });
});
