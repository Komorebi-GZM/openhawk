CREATE TABLE `basin_cursor` (
	`id` integer PRIMARY KEY,
	`state` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `basin_erasure` (
	`project_id` integer NOT NULL,
	`distinct_id` text NOT NULL,
	`cutoff_received_at` text,
	`profiles_through` text,
	`recordings_through` text,
	`profile_generation` integer DEFAULT 0 NOT NULL,
	`retired_through` text DEFAULT '[]' NOT NULL,
	`retired_keys` text DEFAULT '[]' NOT NULL,
	`event_cutoffs` text DEFAULT '[]' NOT NULL,
	CONSTRAINT `basin_erasure_pk` PRIMARY KEY(`project_id`, `distinct_id`),
	CONSTRAINT "basin_erasure_retired" CHECK(json_type("retired_through") = 'array' and json_type("retired_keys") = 'array' and json_array_length("retired_through") = json_array_length("retired_keys") and json_array_length("retired_through") = "profile_generation")
);
--> statement-breakpoint
CREATE TABLE `basin_fold_quarantine` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`project_id` integer NOT NULL,
	`position` text,
	`next` text NOT NULL,
	`span` text,
	`rows` integer NOT NULL,
	`sqlstate` text,
	`error` text NOT NULL,
	`quarantined_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `basin_fold_status` (
	`id` integer PRIMARY KEY,
	`failures` integer NOT NULL,
	`error` text NOT NULL,
	`cursor` text,
	`blocked_since` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `basin_hidden_receipts` (
	`project_id` integer NOT NULL,
	`uuid` text NOT NULL,
	`event` text NOT NULL,
	`hide_after` text NOT NULL,
	CONSTRAINT `basin_hidden_receipts_pk` PRIMARY KEY(`project_id`, `uuid`, `event`),
	CONSTRAINT `fk_basin_hidden_receipts_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`)
);
--> statement-breakpoint
CREATE TABLE `basin_identity_builds` (
	`project_id` integer NOT NULL,
	`build_id` text NOT NULL,
	`state` text NOT NULL,
	`retired_at` text,
	CONSTRAINT `basin_identity_builds_pk` PRIMARY KEY(`project_id`, `build_id`),
	CONSTRAINT `fk_basin_identity_builds_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`),
	CONSTRAINT "basin_identity_builds_retired" CHECK("state" <> 'retired' or "retired_at" is not null)
);
--> statement-breakpoint
CREATE TABLE `basin_identity_candidates` (
	`project_id` integer PRIMARY KEY,
	`build_id` text NOT NULL,
	`capture` integer NOT NULL,
	`stage` text DEFAULT 'writing' NOT NULL,
	`resume_after` text,
	`catchup_target` integer DEFAULT 0 NOT NULL,
	`base_rows` integer DEFAULT 0 NOT NULL,
	`base_checksum` integer DEFAULT 0 NOT NULL,
	`batch` integer DEFAULT 0 NOT NULL,
	`claimed` integer DEFAULT 0 NOT NULL,
	`rows` integer DEFAULT 0 NOT NULL,
	`checksum` integer DEFAULT 0 NOT NULL,
	`covered` integer DEFAULT 0 NOT NULL,
	`delta_files` integer DEFAULT 0 NOT NULL,
	`delta_bytes` integer DEFAULT 0 NOT NULL,
	`pending_batch` integer DEFAULT 0 NOT NULL,
	`pending_rows` integer DEFAULT 0 NOT NULL,
	`pending_checksum` integer DEFAULT 0 NOT NULL,
	`pending_aliases` integer DEFAULT 0 NOT NULL,
	`pending_covered` integer DEFAULT 0 NOT NULL,
	`pending_files` integer DEFAULT 0 NOT NULL,
	`pending_bytes` integer DEFAULT 0 NOT NULL,
	`pending_at` text,
	`losses` integer DEFAULT 0 NOT NULL,
	`worker` text,
	`worker_until` text,
	`lease_until` text,
	`lease_from` text,
	CONSTRAINT `fk_basin_identity_candidates_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`)
);
--> statement-breakpoint
CREATE TABLE `basin_identity_outbox` (
	`project_id` integer NOT NULL,
	`distinct_id` text NOT NULL,
	`seq` integer NOT NULL,
	CONSTRAINT `basin_identity_outbox_pk` PRIMARY KEY(`project_id`, `distinct_id`),
	CONSTRAINT `fk_basin_identity_outbox_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`)
);
--> statement-breakpoint
CREATE TABLE `basin_identity_pins` (
	`project_id` integer NOT NULL,
	`pin_id` text NOT NULL,
	`build_id` text NOT NULL,
	`expires_at` text NOT NULL,
	CONSTRAINT `basin_identity_pins_pk` PRIMARY KEY(`project_id`, `pin_id`),
	CONSTRAINT `fk_basin_identity_pins_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`)
);
--> statement-breakpoint
CREATE TABLE `basin_identity_state` (
	`project_id` integer PRIMARY KEY,
	`head` integer DEFAULT 0 NOT NULL,
	`erasure_epoch` integer DEFAULT 0 NOT NULL,
	`published` integer DEFAULT 0 NOT NULL,
	`published_at` text,
	`build_id` text,
	`build_batch` integer DEFAULT 0 NOT NULL,
	`build_claimed` integer DEFAULT 0 NOT NULL,
	`build_rows` integer DEFAULT 0 NOT NULL,
	`build_checksum` integer DEFAULT 0 NOT NULL,
	`build_base_rows` integer DEFAULT 0 NOT NULL,
	`build_base_checksum` integer DEFAULT 0 NOT NULL,
	`pending_id` text,
	`pending_batch` integer DEFAULT 0 NOT NULL,
	`pending_rows` integer DEFAULT 0 NOT NULL,
	`pending_checksum` integer DEFAULT 0 NOT NULL,
	`pending_aliases` integer DEFAULT 0 NOT NULL,
	`pending_published` integer DEFAULT 0 NOT NULL,
	`pending_at` text,
	`build_base_at` text,
	`build_delta_files` integer DEFAULT 0 NOT NULL,
	`build_delta_bytes` integer DEFAULT 0 NOT NULL,
	`pending_files` integer DEFAULT 0 NOT NULL,
	`pending_bytes` integer DEFAULT 0 NOT NULL,
	CONSTRAINT `fk_basin_identity_state_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`)
);
--> statement-breakpoint
CREATE TABLE `basin_lanes` (
	`project_id` integer PRIMARY KEY,
	`state` text NOT NULL,
	`failures` integer DEFAULT 0 NOT NULL,
	`error` text,
	`blocked_since` text,
	`parts` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `basin_receipt_window` (
	`id` integer PRIMARY KEY,
	`current_slot` integer NOT NULL,
	`rotated_at` text NOT NULL,
	CONSTRAINT "basin_receipt_window_one" CHECK("id" = 1),
	CONSTRAINT "basin_receipt_window_slot" CHECK("current_slot" IN (0, 1))
);
--> statement-breakpoint
CREATE TABLE `basin_receipts` (
	`project_id` integer NOT NULL,
	`uuid` text NOT NULL,
	`event` text NOT NULL,
	`utc_day` integer NOT NULL,
	`received_at` text NOT NULL,
	`slot` integer NOT NULL,
	CONSTRAINT `basin_receipts_pk` PRIMARY KEY(`project_id`, `uuid`, `event`, `utc_day`, `slot`),
	CONSTRAINT `fk_basin_receipts_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`)
);
--> statement-breakpoint
CREATE TABLE `basin_retention` (
	`project_id` integer PRIMARY KEY,
	`expired_before` text,
	`deleted_at` text
);
--> statement-breakpoint
CREATE TABLE `event_deletions` (
	`project_id` integer NOT NULL,
	`person_id` text NOT NULL,
	`created_at` text NOT NULL,
	`delete_verified_at` text,
	CONSTRAINT `event_deletions_pk` PRIMARY KEY(`project_id`, `person_id`)
);
--> statement-breakpoint
CREATE TABLE `event_erasure_files` (
	`path` text PRIMARY KEY NOT NULL,
	`state` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `event_erasure_run` (
	`id` integer PRIMARY KEY,
	`started_at` text NOT NULL,
	`finished_at` text,
	`covers_through` text NOT NULL,
	`source_path` text,
	`source_token` text,
	`clean_sequence` integer
);
--> statement-breakpoint
CREATE TABLE `query_slots` (
	`project_id` integer NOT NULL,
	`lane` text NOT NULL,
	`slot` integer NOT NULL,
	`holder` text NOT NULL,
	`expires_at` text NOT NULL,
	CONSTRAINT `query_slots_pk` PRIMARY KEY(`project_id`, `lane`, `slot`)
);
--> statement-breakpoint
CREATE TABLE `api_keys` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`name` text NOT NULL,
	`description` text,
	`secret_hash` text NOT NULL UNIQUE,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`owner_id` text NOT NULL,
	`owner_email` text,
	`org_id` text,
	`org_name` text,
	`mask_value` text,
	`scopes` text DEFAULT '["*"]' NOT NULL,
	`scoped_teams` text DEFAULT '[]' NOT NULL,
	`scoped_organizations` text DEFAULT '[]' NOT NULL,
	`last_used_at` text,
	`last_rolled_at` text
);
--> statement-breakpoint
CREATE TABLE `error_issues` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))) NOT NULL,
	`project_id` integer NOT NULL,
	`fingerprint` text NOT NULL,
	`name` text,
	`description` text,
	`name_edited` integer DEFAULT false NOT NULL,
	`description_edited` integer DEFAULT false NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`severity` text,
	`resolved_at` text,
	`resolved_until` text,
	`first_seen` text NOT NULL,
	`last_seen` text NOT NULL,
	`occurrences` integer DEFAULT 0 NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	CONSTRAINT `fk_error_issues_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`)
);
--> statement-breakpoint
CREATE TABLE `error_tracking_releases` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))) NOT NULL,
	`project_id` integer NOT NULL,
	`hash_id` text NOT NULL,
	`version` text NOT NULL,
	`project` text NOT NULL,
	`metadata` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	CONSTRAINT `fk_error_tracking_releases_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`)
);
--> statement-breakpoint
CREATE TABLE `error_tracking_symbol_sets` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))) NOT NULL,
	`project_id` integer NOT NULL,
	`ref` text NOT NULL,
	`release_id` text,
	`storage_key` text NOT NULL,
	`content_hash` text,
	`content_length` integer,
	`pending_key` text,
	`pending_length` integer,
	`upload_token_hash` text,
	`upload_expires_at` text,
	`last_used` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	CONSTRAINT `fk_error_tracking_symbol_sets_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`),
	CONSTRAINT `fk_error_tracking_symbol_sets_release_id_error_tracking_releases_id_fk` FOREIGN KEY (`release_id`) REFERENCES `error_tracking_releases`(`id`)
);
--> statement-breakpoint
CREATE TABLE `group_type_mappings` (
	`project_id` integer NOT NULL,
	`group_type_index` integer NOT NULL,
	`group_type` text NOT NULL,
	`assigned_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`created_at` text NOT NULL,
	CONSTRAINT `group_type_mappings_pk` PRIMARY KEY(`project_id`, `group_type_index`),
	CONSTRAINT `fk_group_type_mappings_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`),
	CONSTRAINT "group_type_mappings_index_check" CHECK("group_type_index" in (0, 1, 2, 3, 4))
);
--> statement-breakpoint
CREATE TABLE `group_type_reassignments` (
	`project_id` integer NOT NULL,
	`group_type_index` integer NOT NULL,
	`from_type` text NOT NULL,
	`to_type` text NOT NULL,
	`reassigned_at` text NOT NULL,
	CONSTRAINT `group_type_reassignments_pk` PRIMARY KEY(`project_id`, `group_type_index`, `reassigned_at`),
	CONSTRAINT `fk_group_type_reassignments_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`)
);
--> statement-breakpoint
CREATE TABLE `groups` (
	`project_id` integer NOT NULL,
	`group_type_index` integer NOT NULL,
	`group_key` text NOT NULL,
	`group_properties` text DEFAULT '{}' NOT NULL,
	`created_at` text NOT NULL,
	CONSTRAINT `groups_pk` PRIMARY KEY(`project_id`, `group_type_index`, `group_key`),
	CONSTRAINT `fk_groups_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`)
);
--> statement-breakpoint
CREATE TABLE `person_distinct_ids` (
	`project_id` integer NOT NULL,
	`distinct_id` text NOT NULL,
	`person_id` text NOT NULL,
	`seq` integer NOT NULL,
	CONSTRAINT `person_distinct_ids_pk` PRIMARY KEY(`project_id`, `distinct_id`),
	CONSTRAINT `fk_person_distinct_ids_person_id_persons_id_fk` FOREIGN KEY (`person_id`) REFERENCES `persons`(`id`)
);
--> statement-breakpoint
CREATE TABLE `persons` (
	`id` text PRIMARY KEY NOT NULL,
	`pk` integer NOT NULL UNIQUE,
	`project_id` integer NOT NULL,
	`properties` text DEFAULT '{}' NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`is_identified` integer DEFAULT false NOT NULL,
	`last_seen_at` text,
	`root_distinct_id` text NOT NULL,
	`root_generation` integer NOT NULL,
	CONSTRAINT `fk_persons_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`)
);
--> statement-breakpoint
CREATE TABLE `projects` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`token` text NOT NULL UNIQUE,
	`token_digest` text UNIQUE,
	`name` text NOT NULL,
	`name_key` text UNIQUE,
	`event_retention_days` integer DEFAULT 2558 NOT NULL,
	`replay_retention_days` integer DEFAULT 30 NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`anonymize_ips` integer DEFAULT false NOT NULL,
	`deleting_at` text,
	`uuid` text DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))) NOT NULL UNIQUE,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`settings` text DEFAULT '{}' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `replay_erasures` (
	`project_id` integer NOT NULL,
	`session_id` text NOT NULL,
	`queued_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`erased_at` text,
	`generation` integer DEFAULT 0 NOT NULL,
	`resweep_done_at` text,
	CONSTRAINT `replay_erasures_pk` PRIMARY KEY(`project_id`, `session_id`),
	CONSTRAINT `fk_replay_erasures_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`)
);
--> statement-breakpoint
CREATE TABLE `retired_tokens` (
	`token_digest` text PRIMARY KEY NOT NULL,
	`released_by` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `session_recording_blocks` (
	`object_key` text NOT NULL,
	`project_id` integer NOT NULL,
	`session_id` text NOT NULL,
	`uuid` text NOT NULL,
	`start_time` text NOT NULL,
	`first_url` text,
	`click_count` integer NOT NULL,
	`keypress_count` integer NOT NULL,
	`mouse_activity_count` integer NOT NULL,
	`console_log_count` integer NOT NULL,
	`console_warn_count` integer NOT NULL,
	`console_error_count` integer NOT NULL,
	`active_milliseconds` integer NOT NULL,
	`event_count` integer NOT NULL,
	`size` integer NOT NULL,
	`snapshot_source` text NOT NULL,
	`snapshot_library` text NOT NULL,
	`snapshot_uuids` text DEFAULT '[]' NOT NULL,
	CONSTRAINT `session_recording_blocks_pk` PRIMARY KEY(`project_id`, `session_id`, `uuid`),
	CONSTRAINT `session_recording_blocks_recording_fk` FOREIGN KEY (`project_id`,`session_id`) REFERENCES `session_recordings`(`project_id`,`session_id`)
);
--> statement-breakpoint
CREATE TABLE `session_recordings` (
	`project_id` integer NOT NULL,
	`session_id` text NOT NULL,
	`distinct_id` text NOT NULL,
	`first_timestamp` text NOT NULL,
	`last_timestamp` text NOT NULL,
	`retention_period_days` integer DEFAULT 30 NOT NULL,
	`clock_error_minutes` integer DEFAULT 0 NOT NULL,
	`last_device_time` text,
	`first_received_at` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`expires_at` text GENERATED ALWAYS AS (strftime('%Y-%m-%dT%H:%M:%fZ', first_timestamp, 'start of day', retention_period_days || ' days')) STORED,
	CONSTRAINT `session_recordings_pk` PRIMARY KEY(`project_id`, `session_id`),
	CONSTRAINT `fk_session_recordings_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`)
);
--> statement-breakpoint
CREATE TABLE `dashboard_tiles` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`project_id` integer NOT NULL,
	`dashboard_id` integer NOT NULL,
	`insight_id` integer NOT NULL,
	`layouts` text DEFAULT '{}' NOT NULL,
	`color` text,
	`deleted` integer DEFAULT false NOT NULL,
	`hidden_with_insight` integer DEFAULT false NOT NULL,
	CONSTRAINT `fk_dashboard_tiles_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`),
	CONSTRAINT `fk_dashboard_tiles_dashboard_id_dashboards_id_fk` FOREIGN KEY (`dashboard_id`) REFERENCES `dashboards`(`id`),
	CONSTRAINT `fk_dashboard_tiles_insight_id_insights_id_fk` FOREIGN KEY (`insight_id`) REFERENCES `insights`(`id`)
);
--> statement-breakpoint
CREATE TABLE `dashboards` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`project_id` integer NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`pinned` integer DEFAULT false NOT NULL,
	`creation_mode` text DEFAULT 'default' NOT NULL,
	`filters` text DEFAULT '{}' NOT NULL,
	`created_by_id` text,
	`created_by_email` text,
	`deleted` integer DEFAULT false NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	CONSTRAINT `fk_dashboards_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`)
);
--> statement-breakpoint
CREATE TABLE `insights` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`project_id` integer NOT NULL,
	`short_id` text NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`query` text,
	`tags` text DEFAULT '[]' NOT NULL,
	`favorited` integer DEFAULT false NOT NULL,
	`created_by_id` text,
	`created_by_email` text,
	`last_modified_by_id` text,
	`last_modified_by_email` text,
	`deleted` integer DEFAULT false NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`last_modified_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	CONSTRAINT `fk_insights_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`)
);
--> statement-breakpoint
CREATE TABLE `event_counts` (
	`project_id` integer NOT NULL,
	`hour` text NOT NULL,
	`event` text NOT NULL,
	`count` integer NOT NULL,
	CONSTRAINT `event_counts_pk` PRIMARY KEY(`project_id`, `hour`, `event`),
	CONSTRAINT `fk_event_counts_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`)
);
--> statement-breakpoint
CREATE TABLE `project_arrivals` (
	`project_id` integer PRIMARY KEY,
	`events_first_at` text NOT NULL,
	CONSTRAINT `fk_project_arrivals_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`)
);
--> statement-breakpoint
CREATE TABLE `property_types` (
	`project_id` integer NOT NULL,
	`name` text NOT NULL,
	`type` text NOT NULL,
	`first_received_at` text NOT NULL,
	CONSTRAINT `property_types_pk` PRIMARY KEY(`project_id`, `name`),
	CONSTRAINT `fk_property_types_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`)
);
--> statement-breakpoint
CREATE INDEX `basin_fold_quarantine_project_idx` ON `basin_fold_quarantine` (`project_id`);--> statement-breakpoint
CREATE INDEX `basin_identity_builds_state_idx` ON `basin_identity_builds` (`state`,`retired_at`);--> statement-breakpoint
CREATE INDEX `basin_identity_outbox_seq_idx` ON `basin_identity_outbox` (`project_id`,`seq`);--> statement-breakpoint
CREATE INDEX `basin_identity_pins_build_idx` ON `basin_identity_pins` (`project_id`,`build_id`,`expires_at`);--> statement-breakpoint
CREATE INDEX `event_erasure_files_tag_idx` ON `event_erasure_files` (json_extract("state", '$._tag'),`path`);--> statement-breakpoint
CREATE INDEX `api_keys_owner_idx` ON `api_keys` (`owner_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `error_issues_fingerprint_idx` ON `error_issues` (`project_id`,`fingerprint`);--> statement-breakpoint
CREATE INDEX `error_issues_list_idx` ON `error_issues` (`project_id`,`status`,`last_seen`);--> statement-breakpoint
CREATE UNIQUE INDEX `error_tracking_releases_hash_idx` ON `error_tracking_releases` (`project_id`,`hash_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `error_tracking_symbol_sets_ref_idx` ON `error_tracking_symbol_sets` (`project_id`,`ref`);--> statement-breakpoint
CREATE INDEX `error_tracking_symbol_sets_release_idx` ON `error_tracking_symbol_sets` (`release_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `group_type_mappings_type_idx` ON `group_type_mappings` (`project_id`,`group_type`);--> statement-breakpoint
CREATE INDEX `groups_list_idx` ON `groups` (`project_id`,`group_type_index`,`created_at`,`group_key`);--> statement-breakpoint
CREATE INDEX `person_distinct_ids_person_idx` ON `person_distinct_ids` (`person_id`);--> statement-breakpoint
CREATE INDEX `persons_list_idx` ON `persons` (`project_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `replay_erasures_pending_idx` ON `replay_erasures` (`queued_at`,`project_id`,`session_id`) WHERE "replay_erasures"."erased_at" is null;--> statement-breakpoint
CREATE INDEX `replay_erasures_resweep_idx` ON `replay_erasures` (`erased_at`,`project_id`,`session_id`) WHERE "replay_erasures"."erased_at" is not null and "replay_erasures"."resweep_done_at" is null;--> statement-breakpoint
CREATE INDEX `session_recordings_distinct_id_idx` ON `session_recordings` (`project_id`,`distinct_id`);--> statement-breakpoint
CREATE INDEX `session_recordings_start_idx` ON `session_recordings` (`project_id`,`first_timestamp`,`session_id`);--> statement-breakpoint
CREATE INDEX `session_recordings_expiry_idx` ON `session_recordings` (`project_id`,`expires_at`,`session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `dashboard_tiles_insight_idx` ON `dashboard_tiles` (`dashboard_id`,`insight_id`);--> statement-breakpoint
CREATE INDEX `dashboard_tiles_insight_lookup_idx` ON `dashboard_tiles` (`insight_id`);--> statement-breakpoint
CREATE INDEX `dashboards_project_idx` ON `dashboards` (`project_id`,`deleted`);--> statement-breakpoint
CREATE UNIQUE INDEX `dashboards_project_default_idx` ON `dashboards` (`project_id`) WHERE "dashboards"."creation_mode" = 'template';--> statement-breakpoint
CREATE UNIQUE INDEX `insights_short_id_idx` ON `insights` (`project_id`,`short_id`);--> statement-breakpoint
CREATE INDEX `insights_project_idx` ON `insights` (`project_id`,`deleted`,`last_modified_at`);--> statement-breakpoint
CREATE TRIGGER `projects_token_reserve` BEFORE UPDATE OF `token_digest` ON `projects`
WHEN NEW.`token_digest` IS NOT OLD.`token_digest`
BEGIN
	SELECT RAISE(ABORT, 'UNIQUE constraint failed: retired_tokens.token_digest')
	WHERE EXISTS (
		SELECT 1 FROM `retired_tokens`
		WHERE `token_digest` = NEW.`token_digest` AND `released_by` <> NEW.`id`
	);
	INSERT INTO `retired_tokens` (`token_digest`, `released_by`)
	SELECT OLD.`token_digest`, OLD.`id` WHERE OLD.`token_digest` IS NOT NULL
	ON CONFLICT (`token_digest`) DO UPDATE
	SET `released_by` = excluded.`released_by`;
END;
--> statement-breakpoint
CREATE TRIGGER `projects_token_release` BEFORE DELETE ON `projects`
WHEN OLD.`token_digest` IS NOT NULL
BEGIN
	INSERT INTO `retired_tokens` (`token_digest`, `released_by`)
	VALUES (OLD.`token_digest`, OLD.`id`)
	ON CONFLICT (`token_digest`) DO UPDATE
	SET `released_by` = excluded.`released_by`;
END;
