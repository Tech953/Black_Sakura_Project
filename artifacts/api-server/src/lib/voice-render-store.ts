import { and, asc, desc, eq, lt } from "drizzle-orm";
import { db } from "@workspace/db";
import { voiceRenderJobsTable, type VoiceRenderJob } from "@workspace/db/schema";

export async function createVoiceRenderJob(input: {
  engramId: number;
  profileId: string;
  text: string;
  style: string;
  rate: number;
  seed: number;
  steps: number;
}): Promise<VoiceRenderJob> {
  const [job] = await db.insert(voiceRenderJobsTable).values(input).returning();
  return job;
}

export async function loadVoiceRenderJob(id: number): Promise<VoiceRenderJob | undefined> {
  const [job] = await db.select().from(voiceRenderJobsTable)
    .where(eq(voiceRenderJobsTable.id, id));
  return job;
}

export async function cancelPendingVoiceRenderJob(
  id: number,
): Promise<VoiceRenderJob | undefined> {
  const now = new Date();
  const [job] = await db.update(voiceRenderJobsTable)
    .set({
      status: "canceled",
      error: null,
      completedAt: now,
      updatedAt: now,
    })
    .where(and(
      eq(voiceRenderJobsTable.id, id),
      eq(voiceRenderJobsTable.status, "pending"),
    ))
    .returning();
  return job;
}

export async function listCompletedVoiceRenderJobs(
  engramId: number,
  limit = 50,
): Promise<VoiceRenderJob[]> {
  return db.select().from(voiceRenderJobsTable)
    .where(and(
      eq(voiceRenderJobsTable.engramId, engramId),
      eq(voiceRenderJobsTable.status, "completed"),
    ))
    .orderBy(desc(voiceRenderJobsTable.completedAt), desc(voiceRenderJobsTable.id))
    .limit(limit);
}

export async function loadCompletedVoiceRenderByGeneration(
  engramId: number,
  generationId: string,
): Promise<VoiceRenderJob | undefined> {
  const [job] = await db.select().from(voiceRenderJobsTable)
    .where(and(
      eq(voiceRenderJobsTable.engramId, engramId),
      eq(voiceRenderJobsTable.generationId, generationId),
      eq(voiceRenderJobsTable.status, "completed"),
    ))
    .limit(1);
  return job;
}

export async function claimVoiceRenderJob(): Promise<VoiceRenderJob | undefined> {
  return db.transaction(async (tx) => {
    const [queued] = await tx.select({ id: voiceRenderJobsTable.id })
      .from(voiceRenderJobsTable)
      .where(eq(voiceRenderJobsTable.status, "pending"))
      .orderBy(asc(voiceRenderJobsTable.createdAt))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!queued) return undefined;
    const [job] = await tx.update(voiceRenderJobsTable)
      .set({ status: "processing", startedAt: new Date(), updatedAt: new Date(), error: null })
      .where(and(eq(voiceRenderJobsTable.id, queued.id), eq(voiceRenderJobsTable.status, "pending")))
      .returning();
    return job;
  });
}

export async function recoverStuckVoiceRenderJobs(olderThanMs: number): Promise<number> {
  const now = new Date();
  const rows = await db.update(voiceRenderJobsTable)
    .set({
      status: "failed",
      error: "Render was interrupted while the desktop app was closed.",
      completedAt: now,
      updatedAt: now,
    })
    .where(and(
      eq(voiceRenderJobsTable.status, "processing"),
      lt(voiceRenderJobsTable.startedAt, new Date(Date.now() - olderThanMs)),
    ))
    .returning({ id: voiceRenderJobsTable.id });
  return rows.length;
}
