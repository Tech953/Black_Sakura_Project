-- Additive schema only. No INSERT/UPDATE/DELETE on engrams or archive material.
CREATE UNIQUE INDEX "engrams_id_owner_unique" ON "engrams" USING btree ("id","owner_id");
--> statement-breakpoint
CREATE TABLE "engram_voice_profile_imports" (
  "owner_id" text PRIMARY KEY NOT NULL,
  "profile_id" text NOT NULL,
  "profile_revision" integer NOT NULL,
  "schema_version" text NOT NULL,
  "source_sha256" text NOT NULL,
  "imported_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "task902_import_owner_check" CHECK ("engram_voice_profile_imports"."owner_id" <> '__engram_system_template__'),
  CONSTRAINT "task902_import_profile_check" CHECK ("engram_voice_profile_imports"."profile_id" = 'voice_57373fea79f3473e' and "engram_voice_profile_imports"."profile_revision" = 2 and "engram_voice_profile_imports"."schema_version" = '1.0.0' and "engram_voice_profile_imports"."source_sha256" = '8578d43205553dc022c8784edaef52cbf6f527d6111aeb52e93feff518c20a29'),
  CONSTRAINT "engram_voice_profile_imports_owner_id_accounts_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE "engram_voice_bindings" (
  "engram_id" integer PRIMARY KEY NOT NULL,
  "owner_id" text NOT NULL,
  "bound_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "task902_binding_target_check" CHECK ("engram_voice_bindings"."engram_id" = 580),
  CONSTRAINT "task902_binding_import_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."engram_voice_profile_imports"("owner_id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "task902_binding_engram_owner_fk" FOREIGN KEY ("engram_id","owner_id") REFERENCES "public"."engrams"("id","owner_id") ON DELETE cascade ON UPDATE no action
);
