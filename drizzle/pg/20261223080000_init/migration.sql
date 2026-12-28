CREATE TABLE "basin_cursor" (
	"id" integer PRIMARY KEY,
	"state" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "basin_erasure" (
	"project_id" bigint,
	"distinct_id" text,
	"cutoff_received_at" timestamp with time zone,
	"profiles_through" timestamp with time zone,
	"recordings_through" timestamp with time zone,
	"profile_generation" integer DEFAULT 0 NOT NULL,
	"retired_through" timestamp with time zone[] DEFAULT '{}'::timestamp with time zone[] NOT NULL,
	"retired_keys" text[] DEFAULT '{}'::text[] NOT NULL,
	"event_cutoffs" timestamp with time zone[] DEFAULT '{}'::timestamp with time zone[] NOT NULL,
	CONSTRAINT "basin_erasure_pkey" PRIMARY KEY("project_id","distinct_id"),
	CONSTRAINT "basin_erasure_retired" CHECK (cardinality("retired_through") = cardinality("retired_keys") and cardinality("retired_through") = "profile_generation")
);
--> statement-breakpoint
CREATE TABLE "basin_fold_quarantine" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "basin_fold_quarantine_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" bigint NOT NULL,
	"position" jsonb,
	"next" jsonb NOT NULL,
	"span" jsonb,
	"rows" integer NOT NULL,
	"sqlstate" text,
	"error" text NOT NULL,
	"quarantined_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "basin_fold_status" (
	"id" integer PRIMARY KEY,
	"failures" integer NOT NULL,
	"error" text NOT NULL,
	"cursor" jsonb,
	"blocked_since" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "basin_hidden_receipts" (
	"project_id" bigint,
	"uuid" uuid,
	"event" text,
	"hide_after" timestamp with time zone NOT NULL,
	CONSTRAINT "basin_hidden_receipts_pkey" PRIMARY KEY("project_id","uuid","event")
);
--> statement-breakpoint
CREATE TABLE "basin_identity_builds" (
	"project_id" bigint,
	"build_id" text,
	"state" text NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "basin_identity_builds_pkey" PRIMARY KEY("project_id","build_id"),
	CONSTRAINT "basin_identity_builds_retired" CHECK ("state" <> 'retired' or "retired_at" is not null)
);
--> statement-breakpoint
CREATE TABLE "basin_identity_candidates" (
	"project_id" bigint PRIMARY KEY,
	"build_id" text NOT NULL,
	"capture" bigint NOT NULL,
	"stage" text DEFAULT 'writing' NOT NULL,
	"resume_after" text,
	"catchup_target" bigint DEFAULT 0 NOT NULL,
	"base_rows" bigint DEFAULT 0 NOT NULL,
	"base_checksum" bigint DEFAULT 0 NOT NULL,
	"batch" integer DEFAULT 0 NOT NULL,
	"claimed" integer DEFAULT 0 NOT NULL,
	"rows" bigint DEFAULT 0 NOT NULL,
	"checksum" bigint DEFAULT 0 NOT NULL,
	"covered" bigint DEFAULT 0 NOT NULL,
	"delta_files" integer DEFAULT 0 NOT NULL,
	"delta_bytes" bigint DEFAULT 0 NOT NULL,
	"pending_batch" integer DEFAULT 0 NOT NULL,
	"pending_rows" bigint DEFAULT 0 NOT NULL,
	"pending_checksum" bigint DEFAULT 0 NOT NULL,
	"pending_aliases" bigint DEFAULT 0 NOT NULL,
	"pending_covered" bigint DEFAULT 0 NOT NULL,
	"pending_files" integer DEFAULT 0 NOT NULL,
	"pending_bytes" bigint DEFAULT 0 NOT NULL,
	"pending_at" timestamp with time zone,
	"losses" integer DEFAULT 0 NOT NULL,
	"worker" text,
	"worker_until" timestamp with time zone,
	"lease_until" timestamp with time zone,
	"lease_from" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "basin_identity_outbox" (
	"project_id" bigint,
	"distinct_id" text,
	"seq" bigint NOT NULL,
	CONSTRAINT "basin_identity_outbox_pkey" PRIMARY KEY("project_id","distinct_id")
);
--> statement-breakpoint
CREATE TABLE "basin_identity_pins" (
	"project_id" bigint,
	"pin_id" text,
	"build_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "basin_identity_pins_pkey" PRIMARY KEY("project_id","pin_id")
);
--> statement-breakpoint
CREATE TABLE "basin_identity_state" (
	"project_id" bigint PRIMARY KEY,
	"head" bigint DEFAULT 0 NOT NULL,
	"erasure_epoch" bigint DEFAULT 0 NOT NULL,
	"published" bigint DEFAULT 0 NOT NULL,
	"published_at" timestamp with time zone,
	"build_id" text,
	"build_batch" integer DEFAULT 0 NOT NULL,
	"build_claimed" integer DEFAULT 0 NOT NULL,
	"build_rows" bigint DEFAULT 0 NOT NULL,
	"build_checksum" bigint DEFAULT 0 NOT NULL,
	"build_base_rows" bigint DEFAULT 0 NOT NULL,
	"build_base_checksum" bigint DEFAULT 0 NOT NULL,
	"pending_id" text,
	"pending_batch" integer DEFAULT 0 NOT NULL,
	"pending_rows" bigint DEFAULT 0 NOT NULL,
	"pending_checksum" bigint DEFAULT 0 NOT NULL,
	"pending_aliases" bigint DEFAULT 0 NOT NULL,
	"pending_published" bigint DEFAULT 0 NOT NULL,
	"pending_at" timestamp with time zone,
	"build_base_at" timestamp with time zone,
	"build_delta_files" integer DEFAULT 0 NOT NULL,
	"build_delta_bytes" bigint DEFAULT 0 NOT NULL,
	"pending_files" integer DEFAULT 0 NOT NULL,
	"pending_bytes" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "basin_lanes" (
	"project_id" bigint PRIMARY KEY,
	"state" jsonb NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"error" text,
	"blocked_since" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "basin_receipt_window" (
	"id" integer PRIMARY KEY,
	"current_slot" smallint NOT NULL,
	"rotated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "basin_receipt_window_one" CHECK ("id" = 1),
	CONSTRAINT "basin_receipt_window_slot" CHECK ("current_slot" IN (0, 1))
);
--> statement-breakpoint
CREATE TABLE "basin_receipts" (
	"project_id" bigint,
	"uuid" uuid,
	"event" text,
	"utc_day" integer,
	"received_at" timestamp with time zone NOT NULL,
	"slot" smallint,
	CONSTRAINT "basin_receipts_pkey" PRIMARY KEY("project_id","uuid","event","utc_day","slot")
) PARTITION BY LIST ("slot");
--> statement-breakpoint
CREATE TABLE "basin_receipts_0" PARTITION OF "basin_receipts" FOR VALUES IN (0);
--> statement-breakpoint
CREATE TABLE "basin_receipts_1" PARTITION OF "basin_receipts" FOR VALUES IN (1);
--> statement-breakpoint
CREATE TABLE "basin_retention" (
	"project_id" bigint PRIMARY KEY,
	"expired_before" timestamp with time zone,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "event_deletions" (
	"project_id" bigint,
	"person_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"delete_verified_at" timestamp with time zone,
	CONSTRAINT "event_deletions_pkey" PRIMARY KEY("project_id","person_id")
);
--> statement-breakpoint
CREATE TABLE "event_erasure_files" (
	"path" text PRIMARY KEY,
	"state" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "event_erasure_run" (
	"id" integer PRIMARY KEY,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"covers_through" timestamp with time zone NOT NULL,
	"source_path" text,
	"source_token" text,
	"clean_sequence" bigint
);
--> statement-breakpoint
CREATE TABLE "query_slots" (
	"project_id" bigint,
	"lane" text,
	"slot" integer,
	"holder" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "query_slots_pkey" PRIMARY KEY("project_id","lane","slot")
);
--> statement-breakpoint
CREATE TABLE "api_keys" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "api_keys_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"name" text NOT NULL,
	"description" text,
	"secret_hash" text NOT NULL UNIQUE,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"owner_id" text NOT NULL,
	"owner_email" text,
	"org_id" text,
	"org_name" text,
	"mask_value" text,
	"scopes" text[] DEFAULT '{*}'::text[] NOT NULL,
	"scoped_teams" bigint[] DEFAULT '{}'::bigint[] NOT NULL,
	"scoped_organizations" text[] DEFAULT '{}'::text[] NOT NULL,
	"last_used_at" timestamp with time zone,
	"last_rolled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "error_issues" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"project_id" bigint NOT NULL,
	"fingerprint" text NOT NULL,
	"name" text,
	"description" text,
	"name_edited" boolean DEFAULT false NOT NULL,
	"description_edited" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"severity" text,
	"resolved_at" timestamp with time zone,
	"resolved_until" text,
	"first_seen" timestamp with time zone NOT NULL,
	"last_seen" timestamp with time zone NOT NULL,
	"occurrences" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "error_tracking_releases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"project_id" bigint NOT NULL,
	"hash_id" text NOT NULL,
	"version" text NOT NULL,
	"project" text NOT NULL,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "error_tracking_symbol_sets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"project_id" bigint NOT NULL,
	"ref" text NOT NULL,
	"release_id" uuid,
	"storage_key" text NOT NULL,
	"content_hash" text,
	"content_length" bigint,
	"pending_key" text,
	"pending_length" bigint,
	"upload_token_hash" text,
	"upload_expires_at" timestamp with time zone,
	"last_used" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "group_type_mappings" (
	"project_id" bigint,
	"group_type_index" integer,
	"group_type" text NOT NULL,
	"assigned_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "group_type_mappings_pkey" PRIMARY KEY("project_id","group_type_index"),
	CONSTRAINT "group_type_mappings_index_check" CHECK ("group_type_index" between 0 and 4)
);
--> statement-breakpoint
CREATE TABLE "group_type_reassignments" (
	"project_id" bigint,
	"group_type_index" integer,
	"from_type" text NOT NULL,
	"to_type" text NOT NULL,
	"reassigned_at" timestamp with time zone,
	CONSTRAINT "group_type_reassignments_pk" PRIMARY KEY("project_id","group_type_index","reassigned_at")
);
--> statement-breakpoint
CREATE TABLE "groups" (
	"project_id" bigint,
	"group_type_index" integer,
	"group_key" text,
	"group_properties" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "groups_pkey" PRIMARY KEY("project_id","group_type_index","group_key")
);
--> statement-breakpoint
CREATE TABLE "person_distinct_ids" (
	"project_id" bigint,
	"distinct_id" text,
	"person_id" uuid NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "person_distinct_ids_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	CONSTRAINT "person_distinct_ids_pkey" PRIMARY KEY("project_id","distinct_id")
);
--> statement-breakpoint
CREATE TABLE "persons" (
	"id" uuid PRIMARY KEY,
	"pk" bigint UNIQUE GENERATED ALWAYS AS IDENTITY (sequence name "persons_pk_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" bigint NOT NULL,
	"properties" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"is_identified" boolean DEFAULT false NOT NULL,
	"last_seen_at" timestamp with time zone,
	"root_distinct_id" text NOT NULL,
	"root_generation" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "projects_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"token" text NOT NULL UNIQUE,
	"token_digest" text UNIQUE,
	"name" text NOT NULL,
	"name_key" text UNIQUE,
	"event_retention_days" integer DEFAULT 2558 NOT NULL,
	"replay_retention_days" integer DEFAULT 30 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"anonymize_ips" boolean DEFAULT false NOT NULL,
	"deleting_at" timestamp with time zone,
	"uuid" uuid DEFAULT gen_random_uuid() NOT NULL UNIQUE,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settings" jsonb DEFAULT '{}' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "replay_erasures" (
	"project_id" bigint,
	"session_id" text,
	"queued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"erased_at" timestamp with time zone,
	"generation" integer DEFAULT 0 NOT NULL,
	"resweep_done_at" timestamp with time zone,
	CONSTRAINT "replay_erasures_pkey" PRIMARY KEY("project_id","session_id")
);
--> statement-breakpoint
CREATE TABLE "retired_tokens" (
	"token_digest" text PRIMARY KEY,
	"released_by" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "session_recording_blocks" (
	"object_key" text NOT NULL,
	"project_id" bigint,
	"session_id" text,
	"uuid" uuid,
	"start_time" timestamp with time zone NOT NULL,
	"first_url" text,
	"click_count" integer NOT NULL,
	"keypress_count" integer NOT NULL,
	"mouse_activity_count" integer NOT NULL,
	"console_log_count" integer NOT NULL,
	"console_warn_count" integer NOT NULL,
	"console_error_count" integer NOT NULL,
	"active_milliseconds" bigint NOT NULL,
	"event_count" integer NOT NULL,
	"size" bigint NOT NULL,
	"snapshot_source" text NOT NULL,
	"snapshot_library" text NOT NULL,
	"snapshot_uuids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	CONSTRAINT "session_recording_blocks_pkey" PRIMARY KEY("project_id","session_id","uuid")
);
--> statement-breakpoint
CREATE TABLE "session_recordings" (
	"project_id" bigint,
	"session_id" text,
	"distinct_id" text NOT NULL,
	"first_timestamp" timestamp with time zone NOT NULL,
	"last_timestamp" timestamp with time zone NOT NULL,
	"retention_period_days" integer DEFAULT 30 NOT NULL,
	"clock_error_minutes" integer DEFAULT 0 NOT NULL,
	"last_device_time" timestamp with time zone,
	"first_received_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone GENERATED ALWAYS AS (((first_timestamp at time zone 'UTC')::date + retention_period_days)::timestamp at time zone 'UTC') STORED,
	CONSTRAINT "session_recordings_pkey" PRIMARY KEY("project_id","session_id")
);
--> statement-breakpoint
CREATE TABLE "dashboard_tiles" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "dashboard_tiles_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" bigint NOT NULL,
	"dashboard_id" bigint NOT NULL,
	"insight_id" bigint NOT NULL,
	"layouts" jsonb DEFAULT '{}' NOT NULL,
	"color" text,
	"deleted" boolean DEFAULT false NOT NULL,
	"hidden_with_insight" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dashboards" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "dashboards_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" bigint NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"pinned" boolean DEFAULT false NOT NULL,
	"creation_mode" text DEFAULT 'default' NOT NULL,
	"filters" jsonb DEFAULT '{}' NOT NULL,
	"created_by_id" text,
	"created_by_email" text,
	"deleted" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "insights" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "insights_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" bigint NOT NULL,
	"short_id" text NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"query" jsonb,
	"tags" jsonb DEFAULT '[]' NOT NULL,
	"favorited" boolean DEFAULT false NOT NULL,
	"created_by_id" text,
	"created_by_email" text,
	"last_modified_by_id" text,
	"last_modified_by_email" text,
	"deleted" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_modified_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "event_counts" (
	"project_id" bigint,
	"hour" timestamp with time zone,
	"event" text,
	"count" bigint NOT NULL,
	CONSTRAINT "event_counts_pkey" PRIMARY KEY("project_id","hour","event")
);
--> statement-breakpoint
CREATE TABLE "project_arrivals" (
	"project_id" bigint PRIMARY KEY,
	"events_first_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "property_types" (
	"project_id" bigint,
	"name" text,
	"type" text NOT NULL,
	"first_received_at" timestamp with time zone NOT NULL,
	CONSTRAINT "property_types_pkey" PRIMARY KEY("project_id","name")
);
--> statement-breakpoint
CREATE INDEX "basin_fold_quarantine_project_idx" ON "basin_fold_quarantine" ("project_id");--> statement-breakpoint
CREATE INDEX "basin_identity_builds_state_idx" ON "basin_identity_builds" ("state","retired_at");--> statement-breakpoint
CREATE INDEX "basin_identity_outbox_seq_idx" ON "basin_identity_outbox" ("project_id","seq");--> statement-breakpoint
CREATE INDEX "basin_identity_pins_build_idx" ON "basin_identity_pins" ("project_id","build_id","expires_at");--> statement-breakpoint
CREATE INDEX "event_erasure_files_tag_idx" ON "event_erasure_files" (("state"::jsonb ->> '_tag'),"path");--> statement-breakpoint
CREATE INDEX "api_keys_owner_idx" ON "api_keys" ("owner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "error_issues_fingerprint_idx" ON "error_issues" ("project_id","fingerprint");--> statement-breakpoint
CREATE INDEX "error_issues_list_idx" ON "error_issues" ("project_id","status","last_seen");--> statement-breakpoint
CREATE UNIQUE INDEX "error_tracking_releases_hash_idx" ON "error_tracking_releases" ("project_id","hash_id");--> statement-breakpoint
CREATE UNIQUE INDEX "error_tracking_symbol_sets_ref_idx" ON "error_tracking_symbol_sets" ("project_id","ref");--> statement-breakpoint
CREATE INDEX "error_tracking_symbol_sets_release_idx" ON "error_tracking_symbol_sets" ("release_id");--> statement-breakpoint
CREATE UNIQUE INDEX "group_type_mappings_type_idx" ON "group_type_mappings" ("project_id","group_type");--> statement-breakpoint
CREATE INDEX "groups_list_idx" ON "groups" ("project_id","group_type_index","created_at","group_key");--> statement-breakpoint
CREATE INDEX "person_distinct_ids_person_idx" ON "person_distinct_ids" ("person_id");--> statement-breakpoint
CREATE INDEX "persons_project_idx" ON "persons" ("project_id");--> statement-breakpoint
CREATE INDEX "persons_list_idx" ON "persons" ("project_id","created_at","id");--> statement-breakpoint
CREATE INDEX "replay_erasures_pending_idx" ON "replay_erasures" ("queued_at","project_id","session_id") WHERE "erased_at" is null;--> statement-breakpoint
CREATE INDEX "replay_erasures_resweep_idx" ON "replay_erasures" ("erased_at","project_id","session_id") WHERE "erased_at" is not null and "resweep_done_at" is null;--> statement-breakpoint
CREATE INDEX "session_recordings_distinct_id_idx" ON "session_recordings" ("project_id","distinct_id");--> statement-breakpoint
CREATE INDEX "session_recordings_start_idx" ON "session_recordings" ("project_id","first_timestamp","session_id" collate "C");--> statement-breakpoint
CREATE INDEX "session_recordings_expiry_idx" ON "session_recordings" ("project_id","expires_at","session_id" collate "C");--> statement-breakpoint
CREATE UNIQUE INDEX "dashboard_tiles_insight_idx" ON "dashboard_tiles" ("dashboard_id","insight_id");--> statement-breakpoint
CREATE INDEX "dashboard_tiles_insight_lookup_idx" ON "dashboard_tiles" ("insight_id");--> statement-breakpoint
CREATE INDEX "dashboards_project_idx" ON "dashboards" ("project_id","deleted");--> statement-breakpoint
CREATE UNIQUE INDEX "dashboards_project_default_idx" ON "dashboards" ("project_id") WHERE "creation_mode" = 'template';--> statement-breakpoint
CREATE UNIQUE INDEX "insights_short_id_idx" ON "insights" ("project_id","short_id");--> statement-breakpoint
CREATE INDEX "insights_project_idx" ON "insights" ("project_id","deleted","last_modified_at");--> statement-breakpoint
ALTER TABLE "basin_hidden_receipts" ADD CONSTRAINT "basin_hidden_receipts_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "basin_identity_builds" ADD CONSTRAINT "basin_identity_builds_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "basin_identity_candidates" ADD CONSTRAINT "basin_identity_candidates_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "basin_identity_outbox" ADD CONSTRAINT "basin_identity_outbox_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "basin_identity_pins" ADD CONSTRAINT "basin_identity_pins_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "basin_identity_state" ADD CONSTRAINT "basin_identity_state_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "basin_receipts" ADD CONSTRAINT "basin_receipts_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "error_issues" ADD CONSTRAINT "error_issues_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "error_tracking_releases" ADD CONSTRAINT "error_tracking_releases_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "error_tracking_symbol_sets" ADD CONSTRAINT "error_tracking_symbol_sets_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "error_tracking_symbol_sets" ADD CONSTRAINT "error_tracking_symbol_sets_S8YfuZwEZHD5_fkey" FOREIGN KEY ("release_id") REFERENCES "error_tracking_releases"("id");--> statement-breakpoint
ALTER TABLE "group_type_mappings" ADD CONSTRAINT "group_type_mappings_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "group_type_reassignments" ADD CONSTRAINT "group_type_reassignments_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "groups" ADD CONSTRAINT "groups_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "person_distinct_ids" ADD CONSTRAINT "person_distinct_ids_person_id_persons_id_fkey" FOREIGN KEY ("person_id") REFERENCES "persons"("id");--> statement-breakpoint
ALTER TABLE "persons" ADD CONSTRAINT "persons_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "replay_erasures" ADD CONSTRAINT "replay_erasures_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "session_recording_blocks" ADD CONSTRAINT "session_recording_blocks_recording_fk" FOREIGN KEY ("project_id","session_id") REFERENCES "session_recordings"("project_id","session_id");--> statement-breakpoint
ALTER TABLE "session_recordings" ADD CONSTRAINT "session_recordings_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "dashboard_tiles" ADD CONSTRAINT "dashboard_tiles_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "dashboard_tiles" ADD CONSTRAINT "dashboard_tiles_dashboard_id_dashboards_id_fkey" FOREIGN KEY ("dashboard_id") REFERENCES "dashboards"("id");--> statement-breakpoint
ALTER TABLE "dashboard_tiles" ADD CONSTRAINT "dashboard_tiles_insight_id_insights_id_fkey" FOREIGN KEY ("insight_id") REFERENCES "insights"("id");--> statement-breakpoint
ALTER TABLE "dashboards" ADD CONSTRAINT "dashboards_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "insights" ADD CONSTRAINT "insights_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "event_counts" ADD CONSTRAINT "event_counts_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "project_arrivals" ADD CONSTRAINT "project_arrivals_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "property_types" ADD CONSTRAINT "property_types_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
INSERT INTO "basin_receipt_window" ("id", "current_slot", "rotated_at") VALUES (1, 0, clock_timestamp());
--> statement-breakpoint
CREATE FUNCTION "set_project_token_digest"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	NEW."token_digest" := encode(sha256(convert_to(NEW."token", 'UTF8')), 'hex');
	RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "projects_token_digest" BEFORE INSERT OR UPDATE OF "token", "token_digest" ON "projects" FOR EACH ROW EXECUTE FUNCTION "set_project_token_digest"();
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "set_project_token_digest"() FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION "bump_identity"(p bigint, d text, fence boolean) RETURNS void LANGUAGE plpgsql SET enable_seqscan = off AS $$
DECLARE
	slot text := 'openhawk.identity_seq_' || p;
	fenced text := 'openhawk.identity_fence_' || p;
	next bigint;
BEGIN
	IF NOT EXISTS (SELECT 1 FROM "projects" WHERE "id" = p AND "deleting_at" IS NULL) THEN
		RETURN;
	END IF;
	next := nullif(current_setting(slot, true), '')::bigint;
	IF next IS NULL THEN
		INSERT INTO "basin_identity_state" AS s ("project_id", "head", "erasure_epoch")
		VALUES (p, 1, CASE WHEN fence THEN 1 ELSE 0 END)
		ON CONFLICT ("project_id") DO UPDATE SET
			"head" = s."head" + 1,
			"erasure_epoch" = s."erasure_epoch" + CASE WHEN fence THEN 1 ELSE 0 END
		RETURNING "head" INTO next;
		PERFORM set_config(slot, next::text, true);
		IF fence THEN
			PERFORM set_config(fenced, '1', true);
		END IF;
	ELSIF fence AND coalesce(current_setting(fenced, true), '') <> '1' THEN
		UPDATE "basin_identity_state" SET "erasure_epoch" = "erasure_epoch" + 1 WHERE "project_id" = p;
		PERFORM set_config(fenced, '1', true);
	END IF;
	INSERT INTO "basin_identity_outbox" ("project_id", "distinct_id", "seq")
	VALUES (p, d, next)
	ON CONFLICT ("project_id", "distinct_id") DO UPDATE SET "seq" = excluded."seq";
END
$$;
--> statement-breakpoint
CREATE FUNCTION "identity_alias_key"(p bigint, d text) RETURNS text LANGUAGE plpgsql STABLE SET enable_seqscan = off AS $$
DECLARE
	owner uuid;
	person record;
BEGIN
	SELECT a."person_id" INTO owner
	FROM "person_distinct_ids" a
	WHERE a."project_id" = p AND a."distinct_id" = d;
	IF NOT FOUND THEN
		RETURN NULL;
	END IF;
	SELECT pr."id", pr."project_id", pr."root_distinct_id", pr."root_generation" INTO person
	FROM "persons" pr
	WHERE pr."id" = owner;
	IF NOT FOUND OR person."project_id" <> p THEN
		RETURN NULL;
	END IF;
	RETURN CASE WHEN person."root_generation" = 0 THEN 'd:' || person."root_distinct_id" ELSE person."id"::text END;
END
$$;
--> statement-breakpoint
CREATE FUNCTION "note_identity_alias"(p bigint, d text) RETURNS void LANGUAGE plpgsql SET enable_seqscan = off AS $$
DECLARE k text := "identity_alias_key"(p, d);
BEGIN
	IF k IS NULL OR k <> 'd:' || d
		OR EXISTS (SELECT 1 FROM "basin_erasure" WHERE "project_id" = p AND "distinct_id" = d)
		OR EXISTS (SELECT 1 FROM "basin_identity_outbox" WHERE "project_id" = p AND "distinct_id" = d) THEN
		PERFORM "bump_identity"(p, d, false);
	END IF;
END
$$;
--> statement-breakpoint
CREATE FUNCTION "identity_alias_changed"() RETURNS trigger LANGUAGE plpgsql SET enable_seqscan = off AS $$
BEGIN
	IF TG_OP <> 'INSERT' AND (TG_OP = 'DELETE' OR OLD."project_id" <> NEW."project_id" OR OLD."distinct_id" <> NEW."distinct_id")
		AND EXISTS (SELECT 1 FROM "basin_identity_outbox" WHERE "project_id" = OLD."project_id" AND "distinct_id" = OLD."distinct_id") THEN
		PERFORM "bump_identity"(OLD."project_id", OLD."distinct_id", false);
	END IF;
	IF TG_OP <> 'DELETE' THEN
		PERFORM "note_identity_alias"(NEW."project_id", NEW."distinct_id");
	END IF;
	RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "person_distinct_ids_identity" AFTER INSERT OR DELETE OR UPDATE OF "project_id", "distinct_id", "person_id" ON "person_distinct_ids" FOR EACH ROW EXECUTE FUNCTION "identity_alias_changed"();
--> statement-breakpoint
CREATE FUNCTION "identity_person_changed"() RETURNS trigger LANGUAGE plpgsql SET enable_seqscan = off AS $$
DECLARE alias record;
BEGIN
	IF OLD."id" IS DISTINCT FROM NEW."id" OR OLD."root_distinct_id" IS DISTINCT FROM NEW."root_distinct_id"
		OR OLD."root_generation" IS DISTINCT FROM NEW."root_generation" THEN
		FOR alias IN SELECT "project_id", "distinct_id" FROM "person_distinct_ids" WHERE "person_id" = NEW."id" LOOP
			PERFORM "note_identity_alias"(alias."project_id", alias."distinct_id");
		END LOOP;
	END IF;
	RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "persons_identity" AFTER UPDATE OF "id", "root_distinct_id", "root_generation" ON "persons" FOR EACH ROW EXECUTE FUNCTION "identity_person_changed"();
--> statement-breakpoint
CREATE FUNCTION "identity_erasure_changed"() RETURNS trigger LANGUAGE plpgsql SET enable_seqscan = off AS $$
BEGIN
	IF TG_OP = 'INSERT' THEN
		PERFORM "bump_identity"(NEW."project_id", NEW."distinct_id", NEW."cutoff_received_at" IS NOT NULL);
	ELSIF OLD."cutoff_received_at" IS DISTINCT FROM NEW."cutoff_received_at" THEN
		PERFORM "bump_identity"(NEW."project_id", NEW."distinct_id", true);
	ELSIF OLD."profiles_through" IS DISTINCT FROM NEW."profiles_through"
		OR OLD."profile_generation" IS DISTINCT FROM NEW."profile_generation"
		OR OLD."retired_through" IS DISTINCT FROM NEW."retired_through"
		OR OLD."retired_keys" IS DISTINCT FROM NEW."retired_keys" THEN
		PERFORM "bump_identity"(NEW."project_id", NEW."distinct_id", false);
	END IF;
	RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "basin_erasure_identity" AFTER INSERT OR UPDATE ON "basin_erasure" FOR EACH ROW EXECUTE FUNCTION "identity_erasure_changed"();
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "bump_identity"(bigint, text, boolean) FROM PUBLIC;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "identity_alias_key"(bigint, text) FROM PUBLIC;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "note_identity_alias"(bigint, text) FROM PUBLIC;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "identity_alias_changed"() FROM PUBLIC;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "identity_person_changed"() FROM PUBLIC;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "identity_erasure_changed"() FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION "reserve_project_token"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	released text := encode(sha256(convert_to(OLD."token", 'UTF8')), 'hex');
	claimed text;
BEGIN
	IF TG_OP = 'UPDATE' THEN
		claimed := encode(sha256(convert_to(NEW."token", 'UTF8')), 'hex');
		IF claimed = released THEN
			RETURN NEW;
		END IF;
		PERFORM pg_advisory_xact_lock(hashtext('openhawk:token:' || least(released, claimed)));
		PERFORM pg_advisory_xact_lock(hashtext('openhawk:token:' || greatest(released, claimed)));
		IF EXISTS (
			SELECT 1 FROM "retired_tokens"
			WHERE "token_digest" = claimed
				AND "released_by" <> NEW."id"
		) THEN
			RAISE EXCEPTION 'project token was released by another project'
				USING ERRCODE = 'unique_violation';
		END IF;
	ELSE
		PERFORM pg_advisory_xact_lock(hashtext('openhawk:token:' || released));
	END IF;
	INSERT INTO "retired_tokens" ("token_digest", "released_by")
	VALUES (released, OLD."id")
	ON CONFLICT ("token_digest") DO UPDATE
	SET "released_by" = EXCLUDED."released_by";
	IF TG_OP = 'UPDATE' THEN
		RETURN NEW;
	END IF;
	RETURN OLD;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "projects_token_reserve" BEFORE UPDATE OF "token" OR DELETE ON "projects" FOR EACH ROW EXECUTE FUNCTION "reserve_project_token"();
--> statement-breakpoint
CREATE FUNCTION "commit_project_token"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	released text := encode(sha256(convert_to(OLD."token", 'UTF8')), 'hex');
	claimed text;
BEGIN
	IF TG_OP = 'UPDATE' THEN
		claimed := encode(sha256(convert_to(NEW."token", 'UTF8')), 'hex');
		IF claimed = released THEN
			RETURN NULL;
		END IF;
		IF EXISTS (
			SELECT 1 FROM "retired_tokens"
			WHERE "token_digest" = claimed
				AND "released_by" <> NEW."id"
		) THEN
			RAISE EXCEPTION 'project token was released by another project'
				USING ERRCODE = 'unique_violation';
		END IF;
	END IF;
	RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "projects_token_commit" AFTER UPDATE OF "token" OR DELETE ON "projects" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "commit_project_token"();
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "reserve_project_token"() FROM PUBLIC;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "commit_project_token"() FROM PUBLIC;
--> statement-breakpoint
CREATE TYPE "openhawk_fold_event" AS (
	"pos" integer,
	"uuid" uuid,
	"event" text,
	"distinct_id" text,
	"ts" timestamptz,
	"utc_day" integer,
	"again" boolean,
	"received_at" timestamptz,
	"merge_source" text,
	"allow_identified" boolean,
	"projectable" boolean,
	"makes_person" boolean,
	"ops" jsonb,
	"fingerprint" text,
	"issue_name" text,
	"issue_description" text,
	"severity" text,
	"group_types" text[],
	"group_type" text,
	"group_key" text,
	"group_set" jsonb,
	"chunk_refs" text[],
	"property_types" jsonb,
	"types_of" integer
);
--> statement-breakpoint
CREATE TYPE "openhawk_fold_block" AS (
	"pos" integer,
	"decoded" boolean,
	"distinct_id" text,
	"received_at" timestamptz,
	"session_id" text,
	"uuid" uuid,
	"object_key" text,
	"first_url" text,
	"size" bigint,
	"snapshot_source" text,
	"snapshot_library" text,
	"clock_error_minutes" integer,
	"snapshots" jsonb
);
--> statement-breakpoint
CREATE TYPE "openhawk_fold_snapshot" AS (
	"session_id" text,
	"pos" integer,
	"is_new" boolean,
	"uuid" uuid,
	"start_time" timestamptz,
	"device_time" timestamptz,
	"session_first" timestamptz,
	"session_last" timestamptz,
	"click_count" integer,
	"keypress_count" integer,
	"mouse_activity_count" integer,
	"console_log_count" integer,
	"console_warn_count" integer,
	"console_error_count" integer,
	"active_milliseconds" bigint,
	"event_count" integer
);
--> statement-breakpoint
CREATE FUNCTION openhawk_member_bytes(key text, value jsonb) RETURNS integer
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN value IS NULL THEN 0
    ELSE 8 + octet_length(key) + pg_column_size(jsonb_build_array(value)) - 12 END
$$;
--> statement-breakpoint
CREATE FUNCTION openhawk_props_bytes(props jsonb) RETURNS integer
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT 8 + coalesce(sum(openhawk_member_bytes(p.key, p.value)), 0)::integer
  FROM jsonb_each(props) p
$$;
--> statement-breakpoint
CREATE FUNCTION openhawk_props_fit(props jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT pg_column_size(props || '{}'::jsonb) <= 655360
    OR openhawk_props_bytes(props) <= 655360
$$;
--> statement-breakpoint
CREATE FUNCTION openhawk_keep_props(previous jsonb, candidate jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE WHEN openhawk_props_fit(candidate) THEN candidate ELSE previous END
$$;
--> statement-breakpoint
CREATE FUNCTION openhawk_merge_props(previous jsonb, incoming jsonb, prefer_previous boolean)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE STRICT AS $$
BEGIN
  IF NOT openhawk_props_fit(previous) OR NOT openhawk_props_fit(incoming) THEN
    RETURN previous;
  END IF;
  RETURN openhawk_keep_props(previous, CASE WHEN prefer_previous
    THEN incoming || previous ELSE previous || incoming END);
END
$$;
--> statement-breakpoint
CREATE FUNCTION openhawk_merge_profile_step(previous jsonb, incoming jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT openhawk_merge_props(previous, incoming, false)
$$;
--> statement-breakpoint
CREATE AGGREGATE openhawk_merge_profiles(jsonb) (
  SFUNC = openhawk_merge_profile_step, STYPE = jsonb, INITCOND = '{}'
);
--> statement-breakpoint
REVOKE ALL ON FUNCTION openhawk_member_bytes(text,jsonb), openhawk_props_bytes(jsonb),
  openhawk_props_fit(jsonb), openhawk_keep_props(jsonb,jsonb),
  openhawk_merge_props(jsonb,jsonb,boolean), openhawk_merge_profile_step(jsonb,jsonb),
  openhawk_merge_profiles(jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION "openhawk_apply_ops"("props" jsonb, "edits" jsonb[], "most" integer DEFAULT 1048576) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE
SET plan_cache_mode = force_generic_plan AS $$
DECLARE
	ops jsonb;
	sets jsonb;
	fields jsonb;
	onces jsonb;
	unsets jsonb;
	step jsonb;
	growth integer;
	size integer;
	exact boolean := false;
	changed jsonb := '{}';
	worth boolean;
	minor text[] := ARRAY['$current_url', '$pathname', '$referring_domain', '$referrer',
		'$screen_height', '$screen_width', '$viewport_height', '$viewport_width',
		'$browser', '$browser_version', '$device_type', '$raw_user_agent',
		'$os', '$os_name', '$os_version',
		'$geoip_postal_code', '$geoip_time_zone', '$geoip_latitude', '$geoip_longitude',
		'$geoip_accuracy_radius', '$geoip_subdivision_1_code', '$geoip_subdivision_1_name',
		'$geoip_subdivision_2_code', '$geoip_subdivision_2_name', '$geoip_subdivision_3_code',
		'$geoip_subdivision_3_name', '$geoip_city_confidence', '$geoip_country_confidence',
		'$geoip_postal_code_confidence', '$geoip_subdivision_1_confidence',
		'$geoip_subdivision_2_confidence']::text[];
BEGIN
	props := props || '{}'::jsonb;
	size := pg_column_size(props);
	IF size > most THEN
		size := openhawk_props_bytes(props);
		exact := true;
		IF size > most THEN
			RETURN props;
		END IF;
	END IF;
	FOREACH ops IN ARRAY coalesce(edits, '{}') LOOP
		CONTINUE WHEN ops IS NULL;
		sets := coalesce(ops->'set', '{}');
		onces := coalesce(ops->'set_once', '{}');
		fields := CASE WHEN ops ? 'skip_minor' THEN sets - minor ELSE sets END;
		CONTINUE WHEN changed = '{}' AND size < least(65536, 16 * pg_column_size(ops))
			AND coalesce(ops->'unset', '[]') = '[]'
			AND props @> fields AND ROW(onces || sets || props || fields)::record *= ROW(props)::record;
		unsets := coalesce((SELECT jsonb_object_agg(u.key, true)
			FROM jsonb_array_elements_text(ops->'unset') u(key)
			WHERE u.key IS NOT NULL), '{}');
		SELECT coalesce(jsonb_object_agg(m.key,
				CASE WHEN m.after IS NULL THEN '[]' ELSE jsonb_build_array(m.after) END), '{}'),
			coalesce(sum(openhawk_member_bytes(m.key, m.after) - openhawk_member_bytes(m.key, m.before)), 0),
			bool_or(m.after IS NULL OR (m.before IS NULL AND sets ? m.key)
				OR (m.key <> ALL (minor) AND m.before IS DISTINCT FROM m.after))
		INTO step, growth, worth
		FROM (
			SELECT k.key, k.before,
				CASE WHEN k.before IS NOT NULL AND unsets ? k.key THEN NULL
					WHEN sets ? k.key THEN sets->k.key
					ELSE onces->k.key END AS after
			FROM (
				SELECT n.key, CASE WHEN changed ? n.key THEN changed->n.key->0 ELSE props->n.key END AS before
				FROM (
					SELECT jsonb_object_keys(sets) UNION SELECT jsonb_object_keys(unsets)
					UNION SELECT o.key FROM jsonb_object_keys(onces) o(key)
					WHERE NOT CASE WHEN changed ? o.key THEN changed->o.key <> '[]' ELSE props ? o.key END
				) n(key)
			) k
			WHERE k.before IS NOT NULL OR sets ? k.key OR onces ? k.key
		) m;
		CONTINUE WHEN ops ? 'skip_minor' AND worth IS NOT TRUE;
		IF NOT exact AND size + growth > most THEN
			size := size - pg_column_size(props) + openhawk_props_bytes(props);
			exact := true;
		END IF;
		IF size + growth <= most THEN
			changed := changed || step;
			size := size + growth;
		END IF;
	END LOOP;
	IF changed = '{}' THEN
		RETURN props;
	END IF;
	IF NOT EXISTS (SELECT FROM jsonb_each(changed) c WHERE c.value = '[]') THEN
		RETURN props || (SELECT jsonb_object_agg(c.key, c.value->0) FROM jsonb_each(changed) c);
	END IF;
	RETURN (SELECT coalesce(jsonb_object_agg(m.key, m.value), '{}')
		FROM (
			SELECT p.key, p.value FROM jsonb_each(props) p WHERE NOT changed ? p.key
			UNION ALL
			SELECT c.key, c.value->0 FROM jsonb_each(changed) c WHERE c.value <> '[]'
		) m);
END
$$;
--> statement-breakpoint
CREATE FUNCTION "openhawk_note_arrivals"("project" bigint, "events_first" timestamptz) RETURNS void LANGUAGE sql AS $$
	INSERT INTO project_arrivals (project_id, events_first_at)
	SELECT project, events_first
	FROM (SELECT) one
	LEFT JOIN project_arrivals a ON a.project_id = project
	WHERE a.project_id IS NULL
		OR events_first < a.events_first_at
	ON CONFLICT (project_id) DO UPDATE SET
		events_first_at = least(project_arrivals.events_first_at, excluded.events_first_at)
$$;
--> statement-breakpoint
CREATE FUNCTION "openhawk_sha1"("m" bytea) RETURNS bytea LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
DECLARE
	mask constant bigint := 4294967295;
	h0 bigint := 1732584193; h1 bigint := 4023233417; h2 bigint := 2562383102;
	h3 bigint := 271733878; h4 bigint := 3285377520;
	bits bigint := length(m)::bigint * 8;
	w bigint[]; a bigint; b bigint; c bigint; d bigint; e bigint; f bigint; k bigint; t bigint;
	o int;
BEGIN
	m := m || '\x80'::bytea;
	WHILE length(m) % 64 <> 56 LOOP
		m := m || '\x00'::bytea;
	END LOOP;
	m := m || int8send(bits);
	FOR blk IN 0 .. length(m) / 64 - 1 LOOP
		w := array_fill(0::bigint, ARRAY[80]);
		FOR i IN 0 .. 15 LOOP
			o := blk * 64 + i * 4;
			w[i + 1] := (get_byte(m, o)::bigint << 24) | (get_byte(m, o + 1)::bigint << 16)
				| (get_byte(m, o + 2)::bigint << 8) | get_byte(m, o + 3)::bigint;
		END LOOP;
		FOR i IN 16 .. 79 LOOP
			t := w[i - 2] # w[i - 7] # w[i - 13] # w[i - 15];
			w[i + 1] := ((t << 1) | (t >> 31)) & mask;
		END LOOP;
		a := h0; b := h1; c := h2; d := h3; e := h4;
		FOR i IN 0 .. 79 LOOP
			IF i < 20 THEN
				f := (b & c) | ((b # mask) & d); k := 1518500249;
			ELSIF i < 40 THEN
				f := b # c # d; k := 1859775393;
			ELSIF i < 60 THEN
				f := (b & c) | (b & d) | (c & d); k := 2400959708;
			ELSE
				f := b # c # d; k := 3395469782;
			END IF;
			t := ((((a << 5) | (a >> 27)) & mask) + f + e + k + w[i + 1]) & mask;
			e := d; d := c; c := ((b << 30) | (b >> 2)) & mask; b := a; a := t;
		END LOOP;
		h0 := (h0 + a) & mask; h1 := (h1 + b) & mask; h2 := (h2 + c) & mask;
		h3 := (h3 + d) & mask; h4 := (h4 + e) & mask;
	END LOOP;
	RETURN substring(int8send(h0) FROM 5) || substring(int8send(h1) FROM 5) || substring(int8send(h2) FROM 5)
		|| substring(int8send(h3) FROM 5) || substring(int8send(h4) FROM 5);
END
$$;
--> statement-breakpoint
CREATE FUNCTION "openhawk_person_uuid"("project" bigint, "root" text, "generation" integer) RETURNS uuid LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
DECLARE h bytea;
BEGIN
	IF generation < 0 THEN
		RAISE EXCEPTION 'Invalid person identity';
	END IF;
	h := substring(openhawk_sha1(decode('932979b465c3442484670b66ec27bc22', 'hex')
		|| convert_to(project::text || ':' || root, 'UTF8')
		|| CASE WHEN generation = 0 THEN ''::bytea ELSE '\x00'::bytea || convert_to(generation::text, 'UTF8') END) FROM 1 FOR 16);
	h := set_byte(h, 6, (get_byte(h, 6) & 15) | 80);
	h := set_byte(h, 8, (get_byte(h, 8) & 63) | 128);
	RETURN encode(h, 'hex')::uuid;
END
$$;
--> statement-breakpoint
CREATE FUNCTION "openhawk_rotate_receipts"("behind" boolean) RETURNS boolean LANGUAGE plpgsql
SET lock_timeout = '5s' AS $$
DECLARE
	old_slot smallint;
BEGIN
	SELECT 1 - current_slot INTO old_slot FROM basin_receipt_window
	WHERE id = 1 AND rotated_at <= clock_timestamp() - interval '168 hours'
		AND (NOT behind OR rotated_at <= clock_timestamp() - interval '336 hours')
	FOR UPDATE SKIP LOCKED;
	IF NOT FOUND THEN
		RETURN false;
	END IF;
	IF old_slot = 0 THEN
		TRUNCATE basin_receipts_0;
	ELSE
		TRUNCATE basin_receipts_1;
	END IF;
	UPDATE basin_receipt_window SET current_slot = old_slot, rotated_at = clock_timestamp() WHERE id = 1;
	RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "openhawk_rotate_receipts"(boolean) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION "openhawk_fold_project"("project" bigint, "events_in" jsonb, "blocks_in" jsonb, "cleanup" jsonb, "test_id" text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
	deleting boolean;
	retention record;
	expired timestamptz;
	captured openhawk_fold_event[];
	repeats integer[];
	firsts openhawk_fold_event[];
	moves jsonb := '{}';
	large integer;
	blocks openhawk_fold_block[];
	retired openhawk_fold_block[];
	snapshots openhawk_fold_snapshot[];
	part record;
	part_at timestamptz;
	missing bigint;
	fresh uuid[];
	read_events openhawk_fold_event[];
	hot_slot smallint;
BEGIN
	SELECT p.deleting_at IS NOT NULL, now() - p.event_retention_days * interval '24 hours' INTO deleting, expired
	FROM projects p WHERE p.id = project FOR UPDATE;
	SELECT r.deleted_at IS NOT NULL AS deleted, greatest(r.expired_before, expired) AS expired INTO retention
	FROM basin_retention r WHERE r.project_id = project;
	IF deleting OR coalesce(retention.deleted, false) THEN
		RETURN;
	END IF;
	IF deleting IS NULL THEN
		RAISE EXCEPTION 'Missing Basin project without deletion evidence' USING ERRCODE = 'OH001';
	END IF;

	SELECT current_slot INTO STRICT hot_slot FROM basin_receipt_window WHERE id = 1 FOR SHARE;
	SELECT coalesce(array_agg(e ORDER BY e.pos), '{}') INTO read_events
	FROM jsonb_populate_recordset(NULL::openhawk_fold_event, events_in) e;
	INSERT INTO basin_hidden_receipts AS h (project_id, uuid, event, hide_after)
	SELECT project, m.uuid, m.event, m.after
	FROM (
		SELECT e.uuid, e.event, min(least(
			CASE WHEN e.received_at <= f.cutoff_received_at THEN e.received_at END,
			CASE WHEN k.received_at <= f.cutoff_received_at THEN k.received_at END)) AS after
		FROM unnest(read_events) e
		JOIN basin_erasure f ON f.project_id = project AND f.distinct_id = e.distinct_id
		LEFT JOIN basin_receipts k ON k.project_id = project AND k.uuid = e.uuid AND k.event = e.event
		GROUP BY e.uuid, e.event
	) m
	WHERE m.after IS NOT NULL
	ON CONFLICT (project_id, uuid, event) DO UPDATE SET hide_after = excluded.hide_after
	WHERE excluded.hide_after < h.hide_after;

	WITH claimed AS (
		INSERT INTO basin_receipts (project_id, uuid, event, utc_day, received_at, slot)
		SELECT project, e.uuid, e.event, e.utc_day, e.received_at, hot_slot FROM unnest(read_events) e
		WHERE NOT EXISTS (
			SELECT FROM basin_receipts r WHERE r.project_id = project
				AND r.uuid = e.uuid AND r.event = e.event AND r.utc_day = e.utc_day AND r.slot = 1 - hot_slot)
		AND NOT EXISTS (
			SELECT FROM basin_hidden_receipts h WHERE h.project_id = project
				AND h.uuid = e.uuid AND h.event = e.event AND e.received_at > h.hide_after)
		ON CONFLICT (project_id, uuid, event, utc_day, slot) DO NOTHING
		RETURNING uuid, event, utc_day
	)
	SELECT coalesce(array_agg(e ORDER BY e.pos), '{}'),
		coalesce(array_agg(e.pos) FILTER (WHERE e.again OR EXISTS (
			SELECT FROM basin_receipts r WHERE r.project_id = project AND r.uuid = e.uuid AND r.event = e.event)), '{}')
	INTO captured, repeats
	FROM unnest(read_events) e JOIN claimed c ON c.uuid = e.uuid AND c.event = e.event AND c.utc_day = e.utc_day;

	IF jsonb_array_length(cleanup) > 0 THEN
		UPDATE replay_erasures d SET erased_at = NULL, generation = d.generation + 1, resweep_done_at = NULL,
			queued_at = now()
		WHERE d.project_id = project
			AND d.session_id IN (SELECT jsonb_array_elements_text(cleanup));
	END IF;

	SELECT coalesce(array_agg(b ORDER BY b.pos), '{}') INTO blocks
	FROM jsonb_populate_recordset(NULL::openhawk_fold_block, blocks_in) b;
	IF cardinality(captured) = 0 AND cardinality(blocks) = 0 THEN
		RETURN;
	END IF;

	SELECT coalesce(array_agg(b ORDER BY b.pos) FILTER (WHERE f.recordings_through IS NOT NULL), '{}'),
		coalesce(array_agg(b ORDER BY b.pos) FILTER (WHERE f.recordings_through IS NULL), '{}')
	INTO retired, blocks
	FROM unnest(blocks) b
	LEFT JOIN basin_erasure f ON f.project_id = project AND f.distinct_id = b.distinct_id
		AND b.received_at <= f.recordings_through;
	SELECT coalesce(array_agg(e ORDER BY e.pos), '{}') INTO captured
	FROM unnest(captured) e
	WHERE e.ts >= coalesce(retention.expired, expired)
		AND NOT EXISTS (
			SELECT FROM basin_erasure f
			WHERE f.project_id = project AND f.distinct_id IN (e.distinct_id, e.merge_source)
				AND e.received_at <= f.cutoff_received_at);
	IF EXISTS (SELECT FROM unnest(captured) e WHERE NOT e.projectable) THEN
		RAISE EXCEPTION 'Unprojectable stream event' USING ERRCODE = 'OH002';
	END IF;
	IF EXISTS (SELECT FROM unnest(retired || blocks) b WHERE NOT b.decoded) THEN
		RAISE EXCEPTION 'Recording scope mismatch' USING ERRCODE = 'OH003';
	END IF;

	IF cardinality(retired) > 0 THEN
		WITH doomed AS (
			SELECT DISTINCT b.session_id
			FROM unnest(retired) b
			LEFT JOIN session_recordings s ON s.project_id = project AND s.session_id = b.session_id
			WHERE s.session_id IS NULL OR s.distinct_id = b.distinct_id
		),
		queued AS (
			INSERT INTO replay_erasures (project_id, session_id)
			SELECT project, d.session_id FROM doomed d ORDER BY d.session_id
			ON CONFLICT (project_id, session_id) DO UPDATE
				SET erased_at = NULL, generation = replay_erasures.generation + 1, resweep_done_at = NULL,
					queued_at = now()
			RETURNING session_id
		),
		emptied AS (
			DELETE FROM session_recording_blocks b
			USING queued q
			WHERE b.project_id = project AND b.session_id = q.session_id
		)
		DELETE FROM session_recordings s
		USING queued q
		WHERE s.project_id = project AND s.session_id = q.session_id;
	END IF;

	IF cardinality(blocks) > 0 THEN
		SELECT array_agg((n.session_id, n.pos, n.is_new, n.uuid, n.start_time, n.device_time, n.session_first, n.session_last,
			n.click_count, n.keypress_count, n.mouse_activity_count, n.console_log_count, n.console_warn_count,
			n.console_error_count, n.active_milliseconds, n.event_count)::openhawk_fold_snapshot
			ORDER BY n.pos, n.ordinality)
		INTO snapshots
		FROM (
			SELECT c.session_id, c.pos,
				h.uuid IS NULL AND row_number() OVER (PARTITION BY c.session_id, s.uuid ORDER BY c.pos, s.ordinality) = 1 AS is_new,
				s.uuid, s.start_time + c.jump AS start_time, s.device_time, s.session_first + c.jump AS session_first,
				s.session_last + c.jump AS session_last, s.click_count, s.keypress_count, s.mouse_activity_count,
				s.console_log_count, s.console_warn_count, s.console_error_count, s.active_milliseconds,
				s.event_count, s.ordinality
			FROM (
				SELECT u.*, make_interval(mins => CASE WHEN abs(u.clock_error_minutes - u.usual) < 2.5
					THEN (round(u.clock_error_minutes / 5.0) - round(u.usual / 5.0))::integer * 5 ELSE 0 END) AS jump
				FROM (
					SELECT b.session_id, b.pos, b.snapshots, b.clock_error_minutes, coalesce(r.clock_error_minutes,
						first_value(b.clock_error_minutes) OVER (PARTITION BY b.session_id ORDER BY b.pos)) AS usual
					FROM unnest(blocks) b
					LEFT JOIN session_recordings r ON r.project_id = project AND r.session_id = b.session_id
				) u
			) c
			CROSS JOIN LATERAL jsonb_populate_recordset(NULL::openhawk_fold_snapshot, c.snapshots) WITH ORDINALITY s
			LEFT JOIN (
				SELECT DISTINCT held.session_id, counted.uuid
				FROM session_recording_blocks held
				CROSS JOIN LATERAL unnest(held.snapshot_uuids) counted(uuid)
				WHERE held.project_id = project AND held.session_id IN (
					SELECT r.session_id
					FROM (
						SELECT b.session_id, min((sent->>'device_time')::timestamptz) AS device_time
						FROM unnest(blocks) b CROSS JOIN LATERAL jsonb_array_elements(b.snapshots) sent
						GROUP BY b.session_id
					) e
					JOIN session_recordings r ON r.project_id = project AND r.session_id = e.session_id
						AND (r.last_device_time IS NULL OR e.device_time <= r.last_device_time))
			) h ON h.session_id = c.session_id AND h.uuid = s.uuid
		) n;

		INSERT INTO session_recordings (project_id, session_id, distinct_id,
			first_timestamp, last_timestamp, retention_period_days, clock_error_minutes, last_device_time, first_received_at)
		SELECT project, r.session_id, r.distinct_id, c.first, c.last, p.replay_retention_days,
			r.clock_error_minutes, c.device_time, r.received_at
		FROM (
			SELECT b.session_id, (array_agg(b.distinct_id ORDER BY b.pos))[1] AS distinct_id,
				(array_agg(b.clock_error_minutes ORDER BY b.pos))[1] AS clock_error_minutes,
				min(b.pos) AS pos, min(b.received_at) AS received_at
			FROM unnest(blocks) b
			GROUP BY b.session_id
		) r
		JOIN (
			SELECT n.session_id, min(n.session_first) AS first, max(n.session_last) AS last,
				max(n.device_time) AS device_time
			FROM unnest(snapshots) n
			WHERE n.is_new
			GROUP BY n.session_id
		) c USING (session_id)
		JOIN projects p ON p.id = project
		WHERE NOT EXISTS (
			SELECT FROM replay_erasures d WHERE d.project_id = project AND d.session_id = r.session_id)
		ORDER BY r.pos
		ON CONFLICT (project_id, session_id) DO UPDATE SET
			first_timestamp = least(session_recordings.first_timestamp, excluded.first_timestamp),
			last_timestamp = greatest(session_recordings.last_timestamp, excluded.last_timestamp),
			last_device_time = greatest(session_recordings.last_device_time, excluded.last_device_time);

		INSERT INTO session_recording_blocks (project_id, session_id, uuid, object_key,
			start_time, first_url, click_count, keypress_count,
			mouse_activity_count, console_log_count, console_warn_count,
			console_error_count, active_milliseconds, event_count,
			size, snapshot_source, snapshot_library, snapshot_uuids)
		SELECT project, b.session_id, b.uuid, b.object_key, n.start_time,
			b.first_url, n.click_count, n.keypress_count, n.mouse_activity_count,
			n.console_log_count, n.console_warn_count, n.console_error_count,
			n.active_milliseconds, n.event_count, b.size,
			b.snapshot_source, b.snapshot_library, n.uuids
		FROM unnest(blocks) b
		JOIN (
			SELECT s.pos, min(s.start_time) AS start_time,
				array_agg(s.uuid ORDER BY s.ordinality) AS uuids,
				sum(s.click_count) AS click_count,
				sum(s.keypress_count) AS keypress_count,
				sum(s.mouse_activity_count) AS mouse_activity_count,
				sum(s.console_log_count) AS console_log_count,
				sum(s.console_warn_count) AS console_warn_count,
				sum(s.console_error_count) AS console_error_count,
				sum(s.active_milliseconds) AS active_milliseconds,
				sum(s.event_count) AS event_count
			FROM unnest(snapshots) WITH ORDINALITY s
			WHERE s.is_new
			GROUP BY s.pos
		) n USING (pos)
		WHERE NOT EXISTS (
			SELECT FROM replay_erasures d WHERE d.project_id = project AND d.session_id = b.session_id)
		ORDER BY b.pos
		ON CONFLICT DO NOTHING;

		UPDATE session_recordings s
		SET first_received_at = least(s.first_received_at, r.at)
		FROM (SELECT b.session_id, min(b.received_at) AS at FROM unnest(blocks) b GROUP BY b.session_id) r
		WHERE s.project_id = project AND s.session_id = r.session_id;

		UPDATE replay_erasures d SET erased_at = NULL, generation = d.generation + 1, resweep_done_at = NULL,
			queued_at = now()
		WHERE d.project_id = project AND d.session_id IN (SELECT b.session_id FROM unnest(blocks) b);
	END IF;

	IF cardinality(captured) = 0 THEN
		RETURN;
	END IF;

	firsts := captured;
	IF cardinality(repeats) > 0 THEN
		SELECT coalesce(array_agg(e ORDER BY e.pos), '{}') INTO firsts
		FROM unnest(captured) e WHERE e.pos <> ALL (repeats);
	END IF;

	FOR part IN
		WITH eligible AS (
			SELECT e, count(*) FILTER (WHERE e.merge_source IS NOT NULL) OVER (ORDER BY e.pos) AS seg
			FROM unnest(firsts) e
			WHERE NOT EXISTS (
				SELECT FROM basin_erasure f
				WHERE f.project_id = project AND f.distinct_id IN (e.distinct_id, e.merge_source)
					AND e.received_at <= f.profiles_through)
		)
		SELECT seg, array_agg(e ORDER BY (e).pos) AS members,
			coalesce(array_agg(e) FILTER (WHERE (e).merge_source IS NOT NULL), '{}') AS merges
		FROM eligible WHERE (e).makes_person
		GROUP BY seg ORDER BY seg
	LOOP
		IF cardinality(part.merges) > 0 THEN
			INSERT INTO person_distinct_ids (project_id, distinct_id, person_id)
			SELECT project, e.distinct_id, held.id
			FROM unnest(part.merges) e
			JOIN person_distinct_ids source ON source.project_id = project AND source.distinct_id = e.merge_source
			JOIN persons held ON held.id = coalesce((moves->>source.person_id::text)::uuid, source.person_id)
			WHERE (e.allow_identified OR NOT held.is_identified)
				AND NOT EXISTS (
				SELECT FROM person_distinct_ids known WHERE known.project_id = project AND known.distinct_id = e.distinct_id)
			ON CONFLICT DO NOTHING;
		END IF;

		WITH input AS (
			SELECT ids.id, ids.ts, ids.uuid, coalesce(g.profile_generation, 0) AS generation,
				openhawk_person_uuid(project, ids.id, coalesce(g.profile_generation, 0)) AS person_id
			FROM (
				SELECT DISTINCT ON (v.id) v.id, e.ts, e.uuid, e.pos, v.k
				FROM unnest(part.members) e
				CROSS JOIN LATERAL (VALUES (1, e.distinct_id), (2, e.merge_source)) v(k, id)
				WHERE v.id IS NOT NULL
				ORDER BY v.id, e.pos, v.k
			) ids
			LEFT JOIN basin_erasure g ON g.project_id = project AND g.distinct_id = ids.id AND g.profile_generation > 0
			WHERE NOT EXISTS (
				SELECT FROM person_distinct_ids known WHERE known.project_id = project AND known.distinct_id = ids.id)
			ORDER BY ids.pos, ids.k
		),
		linked AS (
			INSERT INTO person_distinct_ids (project_id, distinct_id, person_id)
			SELECT project, input.id, input.person_id FROM input
			ON CONFLICT DO NOTHING
			RETURNING person_id
		),
		created AS (
			INSERT INTO persons (id, project_id, properties, created_at, root_distinct_id, root_generation)
			SELECT input.person_id, project, jsonb_build_object('$creator_event_uuid', input.uuid::text), input.ts,
				input.id, input.generation
			FROM linked JOIN input ON input.person_id = linked.person_id
			ON CONFLICT (id) DO NOTHING
			RETURNING id
		)
		SELECT coalesce(array_agg(created.id), '{}') INTO fresh FROM created;

		IF cardinality(part.merges) > 0 THEN
			WITH found AS (
				SELECT source.id AS from_id, coalesce((moves->>target.person_id::text)::uuid, target.person_id) AS to_id,
					(SELECT count(*) FROM (
						SELECT FROM person_distinct_ids d
						WHERE d.person_id = ANY (ARRAY(
							SELECT source.id
							UNION ALL
							SELECT m.key::uuid FROM jsonb_each_text(moves) m WHERE m.value = source.id::text))
						LIMIT 10001) l) > 10000 AS large
				FROM unnest(part.merges) e
				JOIN person_distinct_ids target ON target.project_id = project AND target.distinct_id = e.distinct_id
				JOIN person_distinct_ids anon ON anon.project_id = project AND anon.distinct_id = e.merge_source
				JOIN persons source ON source.id = coalesce((moves->>anon.person_id::text)::uuid, anon.person_id)
				WHERE source.id <> coalesce((moves->>target.person_id::text)::uuid, target.person_id)
					AND (e.allow_identified OR NOT source.is_identified)
			),
			pairs AS (
				SELECT f.from_id, f.to_id FROM found f WHERE NOT f.large
			),
			merged AS (
				SELECT pairs.to_id,
					min(source.created_at) FILTER (WHERE source.created_at > 'epoch'::timestamptz AND source.id <> ALL (fresh)) AS created_at,
					max(source.last_seen_at) AS last_seen_at,
					openhawk_merge_profiles(source.properties ORDER BY source.id) AS properties
				FROM pairs
				JOIN persons source ON source.id = pairs.from_id
				GROUP BY pairs.to_id
			),
			updated AS (
				UPDATE persons p SET
					properties = openhawk_merge_props(p.properties, merged.properties, true),
					created_at = least(p.created_at, merged.created_at),
					last_seen_at = greatest(p.last_seen_at, merged.last_seen_at)
				FROM merged WHERE p.id = merged.to_id
			)
			SELECT coalesce((SELECT jsonb_object_agg(m.key, coalesce(pairs.to_id::text, m.value))
					FROM jsonb_each_text(moves) m LEFT JOIN pairs ON pairs.from_id::text = m.value), '{}')
				|| coalesce((SELECT jsonb_object_agg(pairs.from_id, pairs.to_id) FROM pairs), '{}'),
				(SELECT count(*) FROM found f WHERE f.large)
			INTO moves, large;
			IF large > 0 THEN
				PERFORM set_config('openhawk.skipped_merges', (coalesce(
					nullif(current_setting('openhawk.skipped_merges', true), ''), '0')::integer + large)::text, true);
			END IF;

			UPDATE persons p SET is_identified = true
			FROM unnest(part.merges) e
			JOIN person_distinct_ids known ON known.project_id = project AND known.distinct_id = e.distinct_id
			WHERE p.id = coalesce((moves->>known.person_id::text)::uuid, known.person_id) AND NOT p.is_identified;
		END IF;

		WITH resolved AS (
			SELECT e.pos, e.ts, e.ops, e.event, d.person_id,
				(d.person_id = ANY(fresh) AND e.pos = min(e.pos) OVER (PARTITION BY d.person_id)) AS creates
			FROM unnest(part.members) e
			LEFT JOIN LATERAL (
				SELECT coalesce((moves->>l.person_id::text)::uuid, l.person_id) AS person_id FROM person_distinct_ids l
				WHERE l.project_id = project AND l.distinct_id = e.distinct_id) d ON true
		),
		based AS (
			SELECT person.id, person.last_seen_at,
				coalesce(CASE WHEN r.creates THEN openhawk_keep_props(person.properties, openhawk_apply_ops(person.properties, ARRAY[r.ops], 655360)
					|| jsonb_build_object('$creator_event_uuid', person.properties->'$creator_event_uuid'))
				END, person.properties) || '{}'::jsonb AS base
			FROM persons person
			LEFT JOIN resolved r ON r.person_id = person.id AND r.creates
			WHERE person.id IN (SELECT r2.person_id FROM resolved r2)
		),
		edited AS (
			SELECT r.person_id,
				array_agg(CASE WHEN r.event IN ('$identify', '$create_alias', '$merge_dangerously', '$set') THEN r.ops
					ELSE r.ops || '{"skip_minor": true}' END ORDER BY r.pos)
					FILTER (WHERE NOT r.creates AND r.ops IS NOT NULL) AS edits,
				date_trunc('hour', max(r.ts), 'UTC') AS latest
			FROM resolved r
			GROUP BY r.person_id
		),
		decided AS MATERIALIZED (
			SELECT b.id, openhawk_apply_ops(b.base, e.edits, 655360) AS props, greatest(b.last_seen_at, e.latest) AS latest
			FROM based b JOIN edited e ON e.person_id = b.id
		),
		updated AS (
			UPDATE persons p SET properties = c.props, last_seen_at = c.latest
			FROM decided c
			WHERE p.id = c.id
				AND (p.properties IS DISTINCT FROM c.props OR p.last_seen_at IS DISTINCT FROM c.latest)
		)
		SELECT count(*) FILTER (WHERE r.person_id IS NULL) AS unresolved INTO missing FROM resolved r;
		IF missing > 0 THEN
			RAISE EXCEPTION 'Missing profile after identity resolution' USING ERRCODE = 'OH002';
		END IF;
	END LOOP;

	IF moves <> '{}' THEN
		UPDATE person_distinct_ids d SET person_id = m.value::uuid
		FROM jsonb_each_text(moves) m WHERE d.person_id = m.key::uuid;
		DELETE FROM persons p USING jsonb_object_keys(moves) m(id) WHERE p.id = m.id::uuid;
	END IF;

	WITH seen AS (
		SELECT DISTINCT ON (t.group_type) t.group_type, e.ts AS created_at, e.pos, t.i
		FROM unnest(firsts) e
		CROSS JOIN LATERAL unnest(e.group_types) WITH ORDINALITY t(group_type, i)
		WHERE e.makes_person
		ORDER BY t.group_type, e.pos, t.i
	),
	missing AS (
		SELECT seen.*, row_number() OVER (ORDER BY seen.pos, seen.i) AS rank
		FROM seen
		WHERE NOT EXISTS (
			SELECT FROM group_type_mappings m WHERE m.project_id = project AND m.group_type = seen.group_type)
	),
	free AS (
		SELECT slot, row_number() OVER (ORDER BY slot) AS rank
		FROM generate_series(0, 4) slot
		WHERE NOT EXISTS (
			SELECT FROM group_type_mappings m WHERE m.project_id = project AND m.group_type_index = slot)
	)
	INSERT INTO group_type_mappings (project_id, group_type_index, group_type, created_at)
	SELECT project, free.slot, missing.group_type, missing.created_at
	FROM missing JOIN free ON free.rank = missing.rank
	ORDER BY missing.rank
	ON CONFLICT DO NOTHING;

	INSERT INTO groups (project_id, group_type_index, group_key, group_properties, created_at)
	SELECT project, m.group_type_index, g.group_key, openhawk_apply_ops(coalesce(s.group_properties, '{}'), g.edits), g.created_at
	FROM (
		SELECT e.group_type, e.group_key, least(min(e.ts), date_trunc('milliseconds', now())) AS created_at, min(e.pos) AS pos,
			array_agg(jsonb_build_object('set', e.group_set) ORDER BY e.pos) AS edits
		FROM unnest(firsts) e
		WHERE e.makes_person AND e.group_key IS NOT NULL
		GROUP BY e.group_type, e.group_key
	) g
	JOIN group_type_mappings m ON m.project_id = project AND m.group_type = g.group_type
	LEFT JOIN groups s ON s.project_id = project AND s.group_type_index = m.group_type_index AND s.group_key = g.group_key
	ORDER BY g.pos
	ON CONFLICT (project_id, group_type_index, group_key) DO UPDATE SET
		group_properties = excluded.group_properties,
		created_at = least(groups.created_at, excluded.created_at)
	WHERE excluded.group_properties IS DISTINCT FROM groups.group_properties
		OR excluded.created_at < groups.created_at;

	INSERT INTO error_issues (project_id, fingerprint, name, description, severity, first_seen, last_seen, occurrences)
	SELECT project, e.fingerprint,
		(array_agg(e.issue_name ORDER BY e.pos) FILTER (WHERE e.issue_name IS NOT NULL))[1],
		(array_agg(e.issue_description ORDER BY e.pos) FILTER (WHERE e.issue_description IS NOT NULL))[1],
		(array_agg(e.severity ORDER BY e.pos))[1],
		min(e.ts), max(e.ts), count(*)
	FROM unnest(captured) e
	WHERE e.fingerprint IS NOT NULL
	GROUP BY e.fingerprint
	ORDER BY min(e.pos)
	ON CONFLICT (project_id, fingerprint) DO UPDATE SET
		occurrences = error_issues.occurrences + excluded.occurrences,
		first_seen = least(error_issues.first_seen, excluded.first_seen),
		last_seen = greatest(error_issues.last_seen, excluded.last_seen),
		status = CASE WHEN error_issues.status = 'resolved' THEN 'active' ELSE error_issues.status END,
		resolved_at = CASE WHEN error_issues.status = 'resolved' THEN NULL ELSE error_issues.resolved_at END,
		resolved_until = CASE WHEN error_issues.status = 'resolved' THEN NULL ELSE error_issues.resolved_until END;

	SELECT date_trunc('milliseconds', max(e.received_at)) INTO part_at
	FROM unnest(captured) e WHERE cardinality(e.chunk_refs) > 0;
	IF part_at IS NOT NULL THEN
		UPDATE error_tracking_symbol_sets s SET last_used = part_at
		WHERE s.project_id = project
			AND s.ref IN (SELECT DISTINCT r.ref FROM unnest(captured) e, unnest(e.chunk_refs) r(ref))
			AND (s.last_used IS NULL OR s.last_used < part_at - interval '24 hours');
	END IF;

	INSERT INTO event_counts (project_id, hour, event, count)
	SELECT project, date_trunc('hour', e.ts, 'UTC'), e.event, count(*)
	FROM unnest(captured) e
	GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
	ON CONFLICT (project_id, hour, event) DO UPDATE SET count = event_counts.count + excluded.count;

	PERFORM openhawk_note_property_types(jsonb_build_object('id', project, 'most_property_types', 100000,
		'property_types', (
			SELECT coalesce(jsonb_agg(jsonb_build_array(n.name, n.type, n.received_at) ORDER BY n.pos, n.place), '[]')
			FROM (
				SELECT DISTINCT ON (t.value->>0) t.value->>0 AS name, t.value->>1 AS type, k.received_at, k.pos, t.place
				FROM (
					SELECT DISTINCT ON (coalesce(e.types_of, e.pos)) coalesce(e.types_of, e.pos) AS list,
						e.pos, e.received_at
					FROM unnest(captured) e
					ORDER BY coalesce(e.types_of, e.pos), e.pos
				) k
				JOIN unnest(read_events) l ON l.pos = k.list
				CROSS JOIN LATERAL jsonb_array_elements(l.property_types) WITH ORDINALITY t(value, place)
				ORDER BY t.value->>0, k.pos, t.place
			) n)));

	SELECT min(e.received_at) INTO part_at
	FROM unnest(captured) e WHERE e.distinct_id <> test_id;
	IF part_at IS NOT NULL THEN
		PERFORM openhawk_note_arrivals(project, part_at);
	END IF;
END
$$;
--> statement-breakpoint
CREATE FUNCTION "openhawk_note_property_types"("project" jsonb) RETURNS void LANGUAGE sql AS $$
	WITH new AS MATERIALIZED (
		SELECT p.id, t.value->>0 AS name, t.value->>1 AS type, (t.value->>2)::timestamptz AS first_received_at, t.place
		FROM jsonb_array_elements(project->'property_types') WITH ORDINALITY t(value, place)
		JOIN projects p ON p.id = (project->>'id')::bigint
		WHERE p.deleting_at IS NULL AND (
			SELECT k.type FROM property_types k WHERE k.project_id = p.id AND k.name = t.value->>0) IS NULL
	)
	INSERT INTO property_types (project_id, name, type, first_received_at)
	SELECT id, name, type, first_received_at FROM new ORDER BY place
	LIMIT CASE WHEN EXISTS (SELECT FROM new) THEN greatest(0, (project->>'most_property_types')::bigint - (
		SELECT count(*) FROM property_types k WHERE k.project_id = (project->>'id')::bigint)) END
	ON CONFLICT (project_id, name) DO NOTHING;
$$;
--> statement-breakpoint
CREATE FUNCTION "openhawk_set_aside_project"("page" jsonb, "project" jsonb) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
	state text;
	message text := project->>'error';
BEGIN
	IF message IS NULL THEN
		BEGIN
			PERFORM openhawk_fold_project((project->>'id')::bigint, project->'captured', project->'blocks',
				project->'cleanup', page->>'test_id');
			RETURN;
		EXCEPTION WHEN OTHERS THEN
			GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE, message = MESSAGE_TEXT;
			IF NOT (left(state, 2) IN ('22', '23', 'OH') OR state = 'P0001') THEN
				RAISE;
			END IF;
		END;
	END IF;
	INSERT INTO basin_fold_quarantine (project_id, position, next, span, rows, sqlstate, error)
	VALUES ((project->>'id')::bigint, nullif(page->'expected', 'null'::jsonb), page->'next',
		page->'set_aside'->'span', (project->>'rows')::integer, state, left(message, 4000));
END
$$;
--> statement-breakpoint
CREATE FUNCTION "openhawk_move_position"("page" jsonb) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
	main integer := (page->>'cursor')::integer;
	lane bigint := (page->>'lane')::bigint;
BEGIN
	PERFORM FROM basin_cursor WHERE id = main FOR UPDATE;
	IF lane IS NOT NULL THEN
		UPDATE basin_lanes SET state = page->'next',
			failures = 0, error = NULL, blocked_since = NULL
		WHERE project_id = lane AND state = page->'expected';
		IF NOT FOUND THEN
			RETURN false;
		END IF;
		DELETE FROM basin_lanes l USING basin_cursor c
		WHERE l.project_id = lane AND c.id = main AND l.state = c.state;
		RETURN true;
	END IF;
	IF (SELECT coalesce(jsonb_agg(project_id ORDER BY project_id), '[]') FROM basin_lanes)
		<> coalesce(page->'skipped', '[]') THEN
		RETURN false;
	END IF;
	IF page->'expected' = 'null' THEN
		INSERT INTO basin_cursor (id, state) VALUES (main, page->'next') ON CONFLICT DO NOTHING;
	ELSE
		UPDATE basin_cursor SET state = page->'next' WHERE id = main AND state = page->'expected';
	END IF;
	IF NOT FOUND THEN
		RETURN false;
	END IF;
	INSERT INTO basin_lanes (project_id, state)
	SELECT value::bigint, page->'expected'
	FROM jsonb_array_elements_text(coalesce(page->'opens', '[]'));
	RETURN true;
END
$$;
--> statement-breakpoint
CREATE FUNCTION "openhawk_position_failures"("page" jsonb) RETURNS integer LANGUAGE sql STABLE AS $$
	SELECT coalesce(CASE WHEN page->>'lane' IS NULL THEN (
		SELECT failures FROM basin_fold_status WHERE id = (page->>'cursor')::integer
			AND cursor IS NOT DISTINCT FROM nullif(page->'expected', 'null'))
	ELSE (
		SELECT failures FROM basin_lanes WHERE project_id = (page->>'lane')::bigint
			AND state = page->'expected')
	END, 0);
$$;
--> statement-breakpoint
CREATE FUNCTION "openhawk_fold_page"("page" jsonb) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
	project jsonb;
BEGIN
	IF NOT openhawk_move_position(page) THEN
		RETURN false;
	END IF;
	FOR project IN SELECT value FROM jsonb_array_elements(page->'projects') ORDER BY (value->>'id')::bigint LOOP
		IF page ? 'set_aside' THEN
			PERFORM openhawk_set_aside_project(page, project);
		ELSE
			PERFORM openhawk_fold_project((project->>'id')::bigint, project->'captured', project->'blocks',
				project->'cleanup', page->>'test_id');
		END IF;
	END LOOP;
	RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "openhawk_fold_page"(jsonb) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "openhawk_move_position"(jsonb) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "openhawk_position_failures"(jsonb) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "openhawk_set_aside_project"(jsonb, jsonb) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "openhawk_note_property_types"(jsonb) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "openhawk_fold_project"(bigint, jsonb, jsonb, jsonb, text) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "openhawk_note_arrivals"(bigint, timestamptz) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "openhawk_apply_ops"(jsonb, jsonb[], integer) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "openhawk_sha1"(bytea) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "openhawk_person_uuid"(bigint, text, integer) FROM PUBLIC;
