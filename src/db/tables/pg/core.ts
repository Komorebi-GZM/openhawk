import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { REPLAY_RETENTION_DAYS } from "../replay-retention.ts";

export const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const projects = pgTable("projects", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  token: text("token").notNull().unique(),
  tokenDigest: text("token_digest").unique(),
  name: text("name").notNull(),
  nameKey: text("name_key").unique(),
  eventRetentionDays: integer("event_retention_days").notNull().default(2558),
  replayRetentionDays: integer("replay_retention_days")
    .notNull()
    .default(REPLAY_RETENTION_DAYS),
  createdAt: createdAt(),
  anonymizeIps: boolean("anonymize_ips").notNull().default(false),
  deletingAt: timestamp("deleting_at", { withTimezone: true }),
  uuid: uuid("uuid").notNull().unique().defaultRandom(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  settings: jsonb("settings").notNull().default({}),
});

export const retiredTokens = pgTable("retired_tokens", {
  tokenDigest: text("token_digest").primaryKey(),
  releasedBy: bigint("released_by", { mode: "number" }).notNull(),
});

export const persons = pgTable(
  "persons",
  {
    id: uuid("id").primaryKey(),
    pk: bigint("pk", { mode: "number" })
      .notNull()
      .unique()
      .generatedAlwaysAsIdentity(),
    projectId: bigint("project_id", { mode: "number" })
      .notNull()
      .references(() => projects.id),
    properties: jsonb("properties").notNull().default({}),
    createdAt: createdAt(),
    isIdentified: boolean("is_identified").notNull().default(false),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    rootDistinctId: text("root_distinct_id").notNull(),
    rootGeneration: integer("root_generation").notNull(),
  },
  (table) => [
    index("persons_project_idx").on(table.projectId),
    index("persons_list_idx").on(table.projectId, table.createdAt, table.id),
  ],
);

export const personDistinctIds = pgTable(
  "person_distinct_ids",
  {
    projectId: bigint("project_id", { mode: "number" }).notNull(),
    distinctId: text("distinct_id").notNull(),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id),
    seq: bigint("seq", { mode: "number" })
      .notNull()
      .generatedAlwaysAsIdentity(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.distinctId] }),
    index("person_distinct_ids_person_idx").on(table.personId),
  ],
);

export const sessionRecordings = pgTable(
  "session_recordings",
  {
    projectId: bigint("project_id", { mode: "number" })
      .notNull()
      .references(() => projects.id),
    sessionId: text("session_id").notNull(),
    distinctId: text("distinct_id").notNull(),
    firstTimestamp: timestamp("first_timestamp", {
      withTimezone: true,
    }).notNull(),
    lastTimestamp: timestamp("last_timestamp", {
      withTimezone: true,
    }).notNull(),
    retentionPeriodDays: integer("retention_period_days")
      .notNull()
      .default(REPLAY_RETENTION_DAYS),
    clockErrorMinutes: integer("clock_error_minutes").notNull().default(0),
    lastDeviceTime: timestamp("last_device_time", { withTimezone: true }),
    firstReceivedAt: timestamp("first_received_at", {
      withTimezone: true,
    }).notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
    }).generatedAlwaysAs(
      sql`((first_timestamp at time zone 'UTC')::date + retention_period_days)::timestamp at time zone 'UTC'`,
    ),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.sessionId] }),
    index("session_recordings_distinct_id_idx").on(
      table.projectId,
      table.distinctId,
    ),
    index("session_recordings_start_idx").on(
      table.projectId,
      table.firstTimestamp,
      sql`${table.sessionId} collate "C"`,
    ),
    index("session_recordings_expiry_idx").on(
      table.projectId,
      table.expiresAt,
      sql`${table.sessionId} collate "C"`,
    ),
  ],
);

export const sessionRecordingBlocks = pgTable(
  "session_recording_blocks",
  {
    objectKey: text("object_key").notNull(),
    projectId: bigint("project_id", { mode: "number" }).notNull(),
    sessionId: text("session_id").notNull(),
    uuid: uuid("uuid").notNull(),
    startTime: timestamp("start_time", { withTimezone: true }).notNull(),
    firstUrl: text("first_url"),
    clickCount: integer("click_count").notNull(),
    keypressCount: integer("keypress_count").notNull(),
    mouseActivityCount: integer("mouse_activity_count").notNull(),
    consoleLogCount: integer("console_log_count").notNull(),
    consoleWarnCount: integer("console_warn_count").notNull(),
    consoleErrorCount: integer("console_error_count").notNull(),
    activeMilliseconds: bigint("active_milliseconds", {
      mode: "number",
    }).notNull(),
    eventCount: integer("event_count").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    snapshotSource: text("snapshot_source").notNull(),
    snapshotLibrary: text("snapshot_library").notNull(),
    snapshotUuids: uuid("snapshot_uuids")
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.sessionId, table.uuid] }),
    foreignKey({
      name: "session_recording_blocks_recording_fk",
      columns: [table.projectId, table.sessionId],
      foreignColumns: [
        sessionRecordings.projectId,
        sessionRecordings.sessionId,
      ],
    }),
  ],
);

export const replayErasures = pgTable(
  "replay_erasures",
  {
    projectId: bigint("project_id", { mode: "number" })
      .notNull()
      .references(() => projects.id),
    sessionId: text("session_id").notNull(),
    queuedAt: timestamp("queued_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    erasedAt: timestamp("erased_at", { withTimezone: true }),
    generation: integer("generation").notNull().default(0),
    resweepDoneAt: timestamp("resweep_done_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.sessionId] }),
    index("replay_erasures_pending_idx")
      .on(table.queuedAt, table.projectId, table.sessionId)
      .where(sql`${table.erasedAt} is null`),
    index("replay_erasures_resweep_idx")
      .on(table.erasedAt, table.projectId, table.sessionId)
      .where(
        sql`${table.erasedAt} is not null and ${table.resweepDoneAt} is null`,
      ),
  ],
);

export const apiKeys = pgTable(
  "api_keys",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    name: text("name").notNull(),
    description: text("description"),
    secretHash: text("secret_hash").notNull().unique(),
    createdAt: createdAt(),
    ownerId: text("owner_id").notNull(),
    ownerEmail: text("owner_email"),
    orgId: text("org_id"),
    orgName: text("org_name"),
    maskValue: text("mask_value"),
    scopes: text("scopes")
      .array()
      .notNull()
      .default(sql`'{*}'::text[]`),
    scopedTeams: bigint("scoped_teams", { mode: "number" })
      .array()
      .notNull()
      .default(sql`'{}'::bigint[]`),
    scopedOrganizations: text("scoped_organizations")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    lastRolledAt: timestamp("last_rolled_at", { withTimezone: true }),
  },
  (table) => [index("api_keys_owner_idx").on(table.ownerId)],
);

export const errorIssues = pgTable(
  "error_issues",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: bigint("project_id", { mode: "number" })
      .notNull()
      .references(() => projects.id),
    fingerprint: text("fingerprint").notNull(),
    name: text("name"),
    description: text("description"),
    nameEdited: boolean("name_edited").notNull().default(false),
    descriptionEdited: boolean("description_edited").notNull().default(false),
    status: text("status").notNull().default("active"),
    severity: text("severity"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedUntil: text("resolved_until"),
    firstSeen: timestamp("first_seen", { withTimezone: true }).notNull(),
    lastSeen: timestamp("last_seen", { withTimezone: true }).notNull(),
    occurrences: bigint("occurrences", { mode: "number" }).notNull().default(0),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("error_issues_fingerprint_idx").on(
      table.projectId,
      table.fingerprint,
    ),
    index("error_issues_list_idx").on(
      table.projectId,
      table.status,
      table.lastSeen,
    ),
  ],
);

export const groupTypeMappings = pgTable(
  "group_type_mappings",
  {
    projectId: bigint("project_id", { mode: "number" })
      .notNull()
      .references(() => projects.id),
    groupTypeIndex: integer("group_type_index").notNull(),
    groupType: text("group_type").notNull(),
    assignedAt: timestamp("assigned_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.groupTypeIndex] }),
    uniqueIndex("group_type_mappings_type_idx").on(
      table.projectId,
      table.groupType,
    ),
    check(
      "group_type_mappings_index_check",
      sql`${table.groupTypeIndex} between 0 and 4`,
    ),
  ],
);

export const groupTypeReassignments = pgTable(
  "group_type_reassignments",
  {
    projectId: bigint("project_id", { mode: "number" })
      .notNull()
      .references(() => projects.id),
    groupTypeIndex: integer("group_type_index").notNull(),
    fromType: text("from_type").notNull(),
    toType: text("to_type").notNull(),
    reassignedAt: timestamp("reassigned_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({
      name: "group_type_reassignments_pk",
      columns: [table.projectId, table.groupTypeIndex, table.reassignedAt],
    }),
  ],
);

export const groups = pgTable(
  "groups",
  {
    projectId: bigint("project_id", { mode: "number" })
      .notNull()
      .references(() => projects.id),
    groupTypeIndex: integer("group_type_index").notNull(),
    groupKey: text("group_key").notNull(),
    groupProperties: jsonb("group_properties").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.projectId, table.groupTypeIndex, table.groupKey],
    }),
    index("groups_list_idx").on(
      table.projectId,
      table.groupTypeIndex,
      table.createdAt,
      table.groupKey,
    ),
  ],
);

export const errorTrackingReleases = pgTable(
  "error_tracking_releases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: bigint("project_id", { mode: "number" })
      .notNull()
      .references(() => projects.id),
    hashId: text("hash_id").notNull(),
    version: text("version").notNull(),
    project: text("project").notNull(),
    metadata: jsonb("metadata"),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("error_tracking_releases_hash_idx").on(
      table.projectId,
      table.hashId,
    ),
  ],
);

export const errorTrackingSymbolSets = pgTable(
  "error_tracking_symbol_sets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: bigint("project_id", { mode: "number" })
      .notNull()
      .references(() => projects.id),
    ref: text("ref").notNull(),
    releaseId: uuid("release_id").references(() => errorTrackingReleases.id),
    storageKey: text("storage_key").notNull(),
    contentHash: text("content_hash"),
    contentLength: bigint("content_length", { mode: "number" }),
    pendingKey: text("pending_key"),
    pendingLength: bigint("pending_length", { mode: "number" }),
    uploadTokenHash: text("upload_token_hash"),
    uploadExpiresAt: timestamp("upload_expires_at", { withTimezone: true }),
    lastUsed: timestamp("last_used", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("error_tracking_symbol_sets_ref_idx").on(
      table.projectId,
      table.ref,
    ),
    index("error_tracking_symbol_sets_release_idx").on(table.releaseId),
  ],
);
