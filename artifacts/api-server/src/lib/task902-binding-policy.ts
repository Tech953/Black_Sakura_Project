import { createHash } from "node:crypto";

export const TARGET_ID = 580;
export const SYSTEM_OWNER = "__engram_system_template__";
export const PROFILE = Object.freeze({
  profileId: "voice_57373fea79f3473e",
  profileRevision: 2,
  schemaVersion: "1.0.0",
  sourceSha256: "8578d43205553dc022c8784edaef52cbf6f527d6111aeb52e93feff518c20a29",
});
export const MAX_SOURCE_BYTES = 256 * 1024;

export class Task902Error extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const stop = () => new Task902Error(409, "TARGET_CONFIRMATION_REQUIRED",
  "Stop: ask the operator to verify the authenticated account and unique writable Rebecca continuation #580. No binding change was made.");

export type Candidate = { id: number; ownerId: string; name: string; slug: string; isArchival: boolean };
export function requireOwner(owner: unknown): string {
  if (typeof owner !== "string" || !owner.trim() || owner === SYSTEM_OWNER) {
    throw new Task902Error(401, "UNAUTHORIZED", "An existing authenticated account is required.");
  }
  return owner;
}
export function chooseTarget(owner: string, rows: readonly Candidate[]): Candidate {
  requireOwner(owner);
  // Extra fail-closed defense if the caller accidentally passes unscoped rows.
  const candidates = rows.filter(r => r.ownerId === owner && r.isArchival === false &&
    (r.slug === "rebecca" || r.name === "Rebecca"));
  if (candidates.length !== 1) throw stop();
  const target = candidates[0];
  if (!target || target.id !== TARGET_ID || target.slug !== "rebecca" || target.name !== "Rebecca") throw stop();
  return target;
}
export function verifySource(bytes: unknown): typeof PROFILE {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_SOURCE_BYTES) {
    throw new Task902Error(400, "INVALID_SOURCE", "Send the exact audited JSON as application/octet-stream (max 256 KiB).");
  }
  if (createHash("sha256").update(bytes).digest("hex") !== PROFILE.sourceSha256) {
    throw new Task902Error(422, "SOURCE_HASH_MISMATCH", "Source does not match the pinned GitHub audited profile.");
  }
  let value: { schema_version?: unknown; profile?: { id?: unknown; revision?: unknown } };
  try { value = JSON.parse(bytes.toString("utf8")); }
  catch { throw new Task902Error(422, "INVALID_SOURCE", "Invalid audited JSON."); }
  if (value?.schema_version !== PROFILE.schemaVersion || value?.profile?.id !== PROFILE.profileId || value?.profile?.revision !== PROFILE.profileRevision) {
    throw new Task902Error(422, "SOURCE_IDENTITY_MISMATCH", "Unexpected source identity or revision.");
  }
  return PROFILE;
}
export function requireConfirmation(body: unknown): void {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Task902Error(400, "CONFIRMATION_REQUIRED", "Explicit confirmation is required.");
  const v = body as Record<string, unknown>;
  const keys = Object.keys(v).sort().join(",");
  if (keys !== "confirm,engramId,profileId,profileRevision,sourceSha256" || v.confirm !== true || v.engramId !== TARGET_ID ||
      v.profileId !== PROFILE.profileId || v.profileRevision !== PROFILE.profileRevision || v.sourceSha256 !== PROFILE.sourceSha256) {
    throw new Task902Error(400, "CONFIRMATION_REQUIRED", "Confirm only Rebecca #580 and the exact audited profile identity and hash; extra fields are not accepted.");
  }
}
