import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { fileURLToPath } from "node:url";

const { usePostgres } = vi.hoisted(() => {
  delete process.env.PGLITE_DATA_DIR;
  const port = process.env.TASK902_PG_PORT;
  if (port === undefined) {
    process.env.ENGRAM_DB_DRIVER = "pglite";
    return { usePostgres: false };
  }
  // Explicit CI-only switch. Never consume an existing DATABASE_URL.
  if (process.env.GITHUB_ACTIONS !== "true" || !/^[0-9]+$/.test(port) ||
      Number(port) < 1 || Number(port) > 65535) {
    throw new Error("Task #902 PostgreSQL fixture requires an isolated GitHub Actions service");
  }
  process.env.ENGRAM_DB_DRIVER = "node-postgres";
  process.env.DATABASE_URL = `postgresql://task902_ci@127.0.0.1:${port}/task902_ci`;
  return { usePostgres: true };
});
import { closeDb, db, pool, ensureDatabaseReady, accountsTable, engramsTable, engramVoiceBindingsTable as bindings, engramVoiceProfileImportsTable as imports } from "@workspace/db";
import { createTask902Router } from "./task902-voice-bindings";
import { PROFILE, TARGET_ID, SYSTEM_OWNER } from "../lib/task902-binding-policy";

const source = readFileSync(new URL("../../../../voice-profiles/Rebecca_Final_Audited_Voice_Profile.json", import.meta.url));
const OWNER = "task902-test-owner", OTHER = "task902-test-other";
let server: Server, base: string;
const confirm = { confirm: true, engramId: TARGET_ID, profileId: PROFILE.profileId, profileRevision: PROFILE.profileRevision, sourceSha256: PROFILE.sourceSha256 };
const binding = "/engrams/580/voice-binding", importPath = "/voice-profiles/task902/import";
async function fixture(id: number, ownerId: string, overrides: Partial<typeof engramsTable.$inferInsert> = {}) {
  await db.insert(engramsTable).values({ id, ownerId, slug: "rebecca", name: "Rebecca", title: "Fixture", symbol: "R", origin: "Fixture only",
    voiceProfile: { speechStyle: "original", formatting: "plain", vocabulary: [], sampleLines: [], narrationStyle: "original" },
    emotionalBaseline: { valence: 0, arousal: 0, volatility: 0, mood: "steady" },
    environmentAnchor: { name: "fixture", description: "fixture", locations: [], items: [], ambient: "quiet" },
    memorySeed: { relationship: "fixture", facts: ["unchanged"], summary: "fixture" }, guardrails: { framing: "fixture", boundaries: [] }, drives: [], focusThemes: [], ...overrides });
}
function send(url: string, method: string, owner: string | null = OWNER, body?: unknown, intent?: string) {
  const headers: Record<string, string> = {};
  if (owner) headers["x-test-owner"] = owner;
  if (intent) headers["X-Task902-Intent"] = intent;
  if (Buffer.isBuffer(body)) { headers["Content-Type"] = "application/octet-stream"; return fetch(base + url, { method, headers, body: new Uint8Array(body) }); }
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
const upload = (owner: string | null = OWNER, bytes = source) => send(importPath, "POST", owner, bytes, "import");
const bind = (owner: string | null = OWNER, body: unknown = confirm, id = TARGET_ID) => send(`/engrams/${id}/voice-binding`, "PUT", owner, body, "bind");
async function readResponseObject(response: Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json();
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected a JSON response object");
  }
  return value as Record<string, unknown>;
}
async function empty() { expect(await db.select().from(bindings)).toEqual([]); expect(await db.select().from(imports)).toEqual([]); }

beforeAll(async () => {
  if (usePostgres) {
    if (!pool) throw new Error("Expected PostgreSQL connection pool");
    // Refuse to migrate or delete fixtures unless connected to the empty,
    // disposable CI database with the dedicated CI-only role.
    const { rows } = await pool.query(
      "SELECT current_database() AS db, current_user AS role, " +
      "(SELECT count(*)::int FROM information_schema.tables WHERE table_schema IN ('public', 'drizzle')) AS tables",
    );
    if (rows.length !== 1 || rows[0]?.db !== "task902_ci" ||
        rows[0]?.role !== "task902_ci" || rows[0]?.tables !== 0) {
      throw new Error("Refusing to touch a nonempty or unexpected PostgreSQL database");
    }
    await migrate(db, { migrationsFolder: fileURLToPath(new URL("../../../../lib/db/drizzle", import.meta.url)) });
  } else {
    await ensureDatabaseReady({ seed: false });
  }
  const app = express(); app.use(express.json({ limit: "2mb" }));
  app.use("/api", createTask902Router((req, _res, next) => { req.userId = req.get("x-test-owner"); next(); }));
  await new Promise<void>((resolve, reject) => {
    server = app.listen(0, "127.0.0.1", error => error ? reject(error) : resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
}, 60_000);
afterAll(async () => { if (server) await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())); await closeDb(); });
beforeEach(async () => {
  await db.delete(bindings); await db.delete(imports); await db.delete(engramsTable);
  await db.insert(accountsTable).values([{ id: OWNER }, { id: OTHER }, { id: SYSTEM_OWNER }]).onConflictDoNothing();
  await fixture(580, OWNER); await fixture(581, OTHER);
  await fixture(582, OWNER, { slug: "protected-archive-fixture", name: "Rebecca (archive fixture)", isArchival: true });
});

describe(`Task #902 owner-scoped HTTP routes + actual migrated ${usePostgres ? "PostgreSQL" : "PGlite"} database`, () => {
  it("imports only metadata, binds once, reads back and preserves all engram rows", async () => {
    const before = await db.select().from(engramsTable).orderBy(engramsTable.id);
    expect((await readResponseObject(await send(binding, "GET"))).binding).toBeNull();
    expect((await upload()).status).toBe(200);
    expect(await db.select().from(bindings)).toEqual([]);
    const response = await bind(); expect(response.status).toBe(200);
    const first = await readResponseObject(response); expect(first.binding).toMatchObject({ ...PROFILE, engramId: 580 }); expect(first.speechReady).toBe(false);
    expect((await upload()).status).toBe(200);
    expect(await (await bind()).json()).toEqual(first);
    expect(await (await send(binding, "GET")).json()).toEqual(first);
    expect(await db.select().from(bindings)).toHaveLength(1);
    expect(await db.select().from(imports)).toHaveLength(1);
    expect(await db.select().from(engramsTable).orderBy(engramsTable.id)).toEqual(before);
  });
  it("rejects unauthenticated/system owners and foreign or wrong targets", async () => {
    expect((await upload(null)).status).toBe(401);
    expect((await upload(SYSTEM_OWNER)).status).toBe(401);
    expect((await upload(OTHER)).status).toBe(409);
    expect((await bind(OTHER)).status).toBe(409);
    expect((await send(binding, "GET", OTHER)).status).toBe(409);
    expect((await bind(OWNER, confirm, 581)).status).toBe(404);
    expect((await bind(OWNER, confirm, 582)).status).toBe(404);
    await empty();
  });
  it("stops on zero, ambiguous, archived or mismatched eligible candidates", async () => {
    await db.update(engramsTable).set({ isArchival: true }).where(eq(engramsTable.id, 580));
    expect((await upload()).status).toBe(409); await empty();
    await db.update(engramsTable).set({ isArchival: false }).where(eq(engramsTable.id, 580));
    await fixture(583, OWNER, { slug: "rebecca-2" });
    expect((await upload()).status).toBe(409); await empty();
    await db.delete(engramsTable).where(eq(engramsTable.id, 583));
    await db.update(engramsTable).set({ name: "Different name" }).where(eq(engramsTable.id, 580));
    expect((await upload()).status).toBe(409); await empty();
  });
  it("rejects tampering, wrong content, absent intent, forged confirmation and bind before import", async () => {
    expect((await bind()).status).toBe(409);
    const bad = Buffer.from(source); bad[0] = (bad[0] ?? 0) ^ 1;
    expect((await upload(OWNER, bad)).status).toBe(422);
    expect((await send(importPath, "POST", OWNER, source)).status).toBe(400);
    expect((await send(importPath, "POST", OWNER, { path: "not accepted" }, "import")).status).toBe(415);
    expect((await upload(OWNER, Buffer.alloc(256 * 1024 + 1))).status).toBe(413);
    expect((await bind(OWNER, { ...confirm, ownerId: OTHER })).status).toBe(400);
    expect((await bind(OWNER, { ...confirm, confirm: false })).status).toBe(400);
    expect((await bind(OWNER, { ...confirm, profileId: "voice_sasha_draft_001" })).status).toBe(400);
    await empty();
  });
  it("does not expose a previously valid binding after target is made archival or ambiguous", async () => {
    expect((await upload()).status).toBe(200); expect((await bind()).status).toBe(200);
    await fixture(583, OWNER, { slug: "rebecca-2" }); expect((await send(binding, "GET")).status).toBe(409);
    await db.delete(engramsTable).where(eq(engramsTable.id, 583));
    await db.update(engramsTable).set({ isArchival: true }).where(eq(engramsTable.id, 580));
    expect((await send(binding, "GET")).status).toBe(409); expect((await bind()).status).toBe(409);
  });
  it("DB rejects wrong target and owner even if route checks are bypassed", async () => {
    expect((await upload()).status).toBe(200);
    await db.insert(imports).values({ ownerId: OTHER, ...PROFILE });
    await expect(db.insert(bindings).values({ engramId: 580, ownerId: OTHER })).rejects.toThrow();
    await expect(db.insert(bindings).values({ engramId: 581, ownerId: OTHER })).rejects.toThrow();
    await expect(db.insert(imports).values({ ownerId: SYSTEM_OWNER, ...PROFILE })).rejects.toThrow();
    expect(await db.select().from(bindings)).toEqual([]);
  });
  it("serializes duplicate bind requests to one row", async () => {
    expect((await upload()).status).toBe(200);
    const responses = await Promise.all([bind(), bind()]);
    expect(responses.map(r => r.status)).toEqual([200, 200]);
    expect(await db.select().from(bindings)).toHaveLength(1);
  });
});
