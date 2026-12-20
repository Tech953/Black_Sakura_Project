import express, { Router, type RequestHandler } from "express";
import { getAuth } from "@clerk/express";
import { and, eq, or } from "drizzle-orm";
import { db } from "@workspace/db";
import { accountsTable, engramsTable, engramVoiceProfileImportsTable as imports, engramVoiceBindingsTable as bindings } from "@workspace/db/schema";
import { chooseTarget, MAX_SOURCE_BYTES, PROFILE, requireConfirmation, requireOwner, TARGET_ID, Task902Error, verifySource } from "../lib/task902-binding-policy";

// Deliberately no account bootstrap: the task must not provision, reseed, or
// alter any existing engram. Authentication uses the same verified Clerk
// subject as requireAuth, never a client owner value.
const authenticate: RequestHandler = (req, res, next) => {
  try { req.userId = requireOwner(getAuth(req).userId); next(); }
  catch (e) { if (e instanceof Task902Error) res.status(e.status).json({ code: e.code, error: e.message }); else next(e); }
};
const guarded: RequestHandler = (req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    requireOwner(req.userId);
    if (req.params.id !== undefined && req.params.id !== String(TARGET_ID)) {
      throw new Task902Error(404, "NOT_FOUND", "Binding target not found.");
    }
    next();
  } catch (e) { if (e instanceof Task902Error) res.status(e.status).json({ code: e.code, error: e.message }); else next(e); }
};
function intent(value: string): RequestHandler {
  return (req, res, next) => {
    // Non-simple custom header prevents cross-origin form submissions. Browser
    // fetch must also satisfy the application's existing credentialed CORS policy.
    if (req.get("X-Task902-Intent") !== value) {
      res.status(400).json({ code: "INTENT_REQUIRED", error: "Explicit Task #902 request intent required." }); return;
    }
    next();
  };
}
function handle(fn: (req: Parameters<RequestHandler>[0], res: Parameters<RequestHandler>[1]) => Promise<void>): RequestHandler {
  return async (req, res, next) => {
    try { await fn(req, res); }
    catch (e) {
      if (e instanceof Task902Error) { res.status(e.status).json({ code: e.code, error: e.message }); return; }
      next(e);
    }
  };
}
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
async function eligible(tx: Tx, owner: string) {
  // Account row lock serializes this task's import/bind/read-back operations
  // without mutating the account. Only existing accounts can proceed.
  const [account] = await tx.select({ id: accountsTable.id }).from(accountsTable).where(eq(accountsTable.id, owner)).for("update");
  if (!account) throw new Task902Error(409, "TARGET_CONFIRMATION_REQUIRED", "Stop: verify the existing account and writable Rebecca continuation #580.");
  const rows = await tx.select({ id: engramsTable.id, ownerId: engramsTable.ownerId, name: engramsTable.name, slug: engramsTable.slug, isArchival: engramsTable.isArchival })
    .from(engramsTable).where(and(eq(engramsTable.ownerId, owner), eq(engramsTable.isArchival, false), or(eq(engramsTable.slug, "rebecca"), eq(engramsTable.name, "Rebecca"))))
    .orderBy(engramsTable.id).limit(2).for("update");
  return chooseTarget(owner, rows);
}
async function imported(tx: Tx, owner: string) {
  const [row] = await tx.select().from(imports).where(eq(imports.ownerId, owner));
  if (row && (row.profileId !== PROFILE.profileId || row.profileRevision !== PROFILE.profileRevision || row.schemaVersion !== PROFILE.schemaVersion || row.sourceSha256 !== PROFILE.sourceSha256)) {
    throw new Task902Error(409, "SOURCE_CONFLICT", "Imported profile metadata differs from the audited source. Stop for review.");
  }
  return row;
}
async function readBack(tx: Tx, owner: string) {
  const source = await imported(tx, owner);
  const [row] = await tx.select().from(bindings).where(and(eq(bindings.engramId, TARGET_ID), eq(bindings.ownerId, owner)));
  if (row && !source) throw new Task902Error(409, "SOURCE_CONFLICT", "Binding source is unavailable. Stop for review.");
  return { engramId: TARGET_ID, profile: source ? PROFILE : null, importedAt: source?.importedAt ?? null,
    binding: row ? { ...PROFILE, engramId: TARGET_ID, boundAt: row.boundAt } : null,
    speechReady: false, speechReadiness: "not_verified_task902_metadata_only" };
}

// The injection seam is used only by isolated HTTP tests. Production exports the
// router below with real Clerk authentication. No test headers in production.
export function createTask902Router(auth: RequestHandler = authenticate) {
  const router = Router();
  router.post("/voice-profiles/task902/import", auth, guarded, intent("import"),
    (req, res, next) => { if (req.is("application/octet-stream") !== "application/octet-stream" || req.get("Content-Encoding") && req.get("Content-Encoding") !== "identity") { res.status(415).json({ code: "CONTENT_TYPE", error: "Send uncompressed application/octet-stream." }); return; } next(); },
    express.raw({ type: "application/octet-stream", limit: MAX_SOURCE_BYTES, inflate: false }),
    handle(async (req, res) => {
      const owner = requireOwner(req.userId);
      // Verification before starting a transaction; never save the raw bytes.
      verifySource(req.body);
      const result = await db.transaction(async tx => {
        await eligible(tx, owner);
        await tx.insert(imports).values({ ownerId: owner, ...PROFILE }).onConflictDoNothing();
        return readBack(tx, owner);
      });
      res.json(result);
    }));
  router.put("/engrams/:id/voice-binding", auth, guarded, intent("bind"), handle(async (req, res) => {
    const owner = requireOwner(req.userId);
    if (!req.is("application/json")) throw new Task902Error(415, "CONTENT_TYPE", "Send application/json.");
    requireConfirmation(req.body);
    const result = await db.transaction(async tx => {
      await eligible(tx, owner);
      if (!await imported(tx, owner)) throw new Task902Error(409, "IMPORT_REQUIRED", "Import the exact audited profile first.");
      await tx.insert(bindings).values({ engramId: TARGET_ID, ownerId: owner }).onConflictDoNothing();
      const result = await readBack(tx, owner);
      if (!result.binding) throw new Task902Error(409, "BINDING_CONFLICT", "Binding was not recorded for this owner. Stop for review.");
      return result;
    });
    res.json(result);
  }));
  router.get("/engrams/:id/voice-binding", auth, guarded, handle(async (req, res) => {
    const owner = requireOwner(req.userId);
    res.json(await db.transaction(async tx => { await eligible(tx, owner); return readBack(tx, owner); }));
  }));
  return router;
}
export default createTask902Router();
