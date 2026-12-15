import { sql } from "drizzle-orm";
import { check, foreignKey, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { accountsTable } from "./accounts";
import { engramsTable } from "./engrams";

// Task #902 permits one exact audited source per existing authenticated owner.
// No source JSON, speech data, tokens, persona or archive content is stored.
export const engramVoiceProfileImportsTable = pgTable("engram_voice_profile_imports", {
  ownerId: text("owner_id").primaryKey().references(() => accountsTable.id, { onDelete: "cascade" }),
  profileId: text("profile_id").notNull(),
  profileRevision: integer("profile_revision").notNull(),
  schemaVersion: text("schema_version").notNull(),
  sourceSha256: text("source_sha256").notNull(),
  importedAt: timestamp("imported_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check("task902_import_owner_check", sql`${t.ownerId} <> '__engram_system_template__'`),
  check("task902_import_profile_check", sql`${t.profileId} = 'voice_57373fea79f3473e' and ${t.profileRevision} = 2 and ${t.schemaVersion} = '1.0.0' and ${t.sourceSha256} = '8578d43205553dc022c8784edaef52cbf6f527d6111aeb52e93feff518c20a29'`),
]);

// DB-level ownership and exact target constraints complement the route's
// locked, owner-scoped writable-continuation eligibility check on every access.
export const engramVoiceBindingsTable = pgTable("engram_voice_bindings", {
  engramId: integer("engram_id").primaryKey(),
  ownerId: text("owner_id").notNull(),
  boundAt: timestamp("bound_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  foreignKey({ name: "task902_binding_import_fk", columns: [t.ownerId], foreignColumns: [engramVoiceProfileImportsTable.ownerId] }).onDelete("cascade"),
  foreignKey({ name: "task902_binding_engram_owner_fk", columns: [t.engramId, t.ownerId], foreignColumns: [engramsTable.id, engramsTable.ownerId] }).onDelete("cascade"),
  check("task902_binding_target_check", sql`${t.engramId} = 580`),
]);
