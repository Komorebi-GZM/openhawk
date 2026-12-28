import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

import { REPLAY_RETENTION_DAYS } from "../replay-retention.ts";
import { now, time } from "./time.ts";

export const createdAt = () => time("created_at").notNull().default(now);

const json = (name: string) => text(name, { mode: "json" });

const uuid = (name: string) => text(name);

const randomUuid = sql`(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))`;

export const projects = sqliteTable("projects", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  token: text("token").notNull().unique(),
  tokenDigest: text("token_digest").unique(),
  name: text("name").notNull(),
  nameKey: text("name_key").unique(),
  eventRetentionDays: integer("event_retention_days").notNull().default(2558),
  replayRetentionDays: integer("replay_retention_days")
    .notNull()
    .default(REPLAY_RETENTION_DAYS),
  createdAt: createdAt(),
  anonymizeIps: integer("anonymize_ips", { mode: "boolean" })
    .notNull()
    .default(false),
  deletingAt: time("deleting_at"),
  uuid: uuid("uuid").notNull().unique().default(randomUuid),
  updatedAt: time("updated_at").notNull().default(now),
  settings: json("settings").notNull().default({}),
});

export const retiredTokens = sqliteTable(
  "retired_tokens",
  {
    tokenDigest: text("token_digest").notNull(),
    releasedBy: integer("released_by").notNull(),
  },
  (table) => [primaryKey({ columns: [table.tokenDigest] })],
);

export const persons = sqliteTable(
  "persons",
  {
    id: uuid("id").notNull(),
    pk: integer("pk").notNull().unique(),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id),
    properties: json("properties").notNull().default({}),
    createdAt: createdAt(),
    isIdentified: integer("is_identified", { mode: "boolean" })
      .notNull()
      .default(false),
    lastSeenAt: time("last_seen_at"),
    rootDistinctId: text("root_distinct_id").notNull(),
    rootGeneration: integer("root_generation").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    index("persons_list_idx").on(table.projectId, table.createdAt, table.id),
  ],
);

export const personDistinctIds = sqliteTable(
  "person_distinct_ids",
  {
    projectId: integer("project_id").notNull(),
    distinctId: text("distinct_id").notNull(),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id),
    seq: integer("seq").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.distinctId] }),
    index("person_distinct_ids_person_idx").on(table.personId),
  ],
);

export const sessionRecordings = sqliteTable(
  "session_recordings",
  {
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id),
    sessionId: text("session_id").notNull(),
    distinctId: text("distinct_id").notNull(),
    firstTimestamp: time("first_timestamp").notNull(),
    lastTimestamp: time("last_timestamp").notNull(),
    retentionPeriodDays: integer("retention_period_days")
      .notNull()
      .default(REPLAY_RETENTION_DAYS),
    clockErrorMinutes: integer("clock_error_minutes").notNull().default(0),
    lastDeviceTime: time("last_device_time"),
    firstReceivedAt: time("first_received_at").notNull(),
    createdAt: createdAt(),
    expiresAt: time("expires_at").generatedAlwaysAs(
      sql`strftime('%Y-%m-%dT%H:%M:%fZ', first_timestamp, 'start of day', retention_period_days || ' days')`,
      { mode: "stored" },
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
      table.sessionId,
    ),
    index("session_recordings_expiry_idx").on(
      table.projectId,
      table.expiresAt,
      table.sessionId,
    ),
  ],
);

export const sessionRecordingBlocks = sqliteTable(
  "session_recording_blocks",
  {
    objectKey: text("object_key").notNull(),
    projectId: integer("project_id").notNull(),
    sessionId: text("session_id").notNull(),
    uuid: uuid("uuid").notNull(),
    startTime: time("start_time").notNull(),
    firstUrl: text("first_url"),
    clickCount: integer("click_count").notNull(),
    keypressCount: integer("keypress_count").notNull(),
    mouseActivityCount: integer("mouse_activity_count").notNull(),
    consoleLogCount: integer("console_log_count").notNull(),
    consoleWarnCount: integer("console_warn_count").notNull(),
    consoleErrorCount: integer("console_error_count").notNull(),
    activeMilliseconds: integer("active_milliseconds").notNull(),
    eventCount: integer("event_count").notNull(),
    size: integer("size").notNull(),
    snapshotSource: text("snapshot_source").notNull(),
    snapshotLibrary: text("snapshot_library").notNull(),
    snapshotUuids: json("snapshot_uuids")
      .$type<string[]>()
      .notNull()
      .default([]),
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

export const replayErasures = sqliteTable(
  "replay_erasures",
  {
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id),
    sessionId: text("session_id").notNull(),
    queuedAt: time("queued_at").notNull().default(now),
    erasedAt: time("erased_at"),
    generation: integer("generation").notNull().default(0),
    resweepDoneAt: time("resweep_done_at"),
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

export const apiKeys = sqliteTable(
  "api_keys",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull(),
    description: text("description"),
    secretHash: text("secret_hash").notNull().unique(),
    createdAt: createdAt(),
    ownerId: text("owner_id").notNull(),
    ownerEmail: text("owner_email"),
    orgId: text("org_id"),
    orgName: text("org_name"),
    maskValue: text("mask_value"),
    scopes: json("scopes").$type<string[]>().notNull().default(["*"]),
    scopedTeams: json("scoped_teams").$type<number[]>().notNull().default([]),
    scopedOrganizations: json("scoped_organizations")
      .$type<string[]>()
      .notNull()
      .default([]),
    lastUsedAt: time("last_used_at"),
    lastRolledAt: time("last_rolled_at"),
  },
  (table) => [index("api_keys_owner_idx").on(table.ownerId)],
);

export const errorIssues = sqliteTable(
  "error_issues",
  {
    id: uuid("id").notNull().default(randomUuid),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id),
    fingerprint: text("fingerprint").notNull(),
    name: text("name"),
    description: text("description"),
    nameEdited: integer("name_edited", { mode: "boolean" })
      .notNull()
      .default(false),
    descriptionEdited: integer("description_edited", { mode: "boolean" })
      .notNull()
      .default(false),
    status: text("status").notNull().default("active"),
    severity: text("severity"),
    resolvedAt: time("resolved_at"),
    resolvedUntil: text("resolved_until"),
    firstSeen: time("first_seen").notNull(),
    lastSeen: time("last_seen").notNull(),
    occurrences: integer("occurrences").notNull().default(0),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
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

export const groupTypeMappings = sqliteTable(
  "group_type_mappings",
  {
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id),
    groupTypeIndex: integer("group_type_index").notNull(),
    groupType: text("group_type").notNull(),
    assignedAt: time("assigned_at").notNull().default(now),
    createdAt: time("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.groupTypeIndex] }),
    uniqueIndex("group_type_mappings_type_idx").on(
      table.projectId,
      table.groupType,
    ),
    check(
      "group_type_mappings_index_check",
      sql`${table.groupTypeIndex} in (0, 1, 2, 3, 4)`,
    ),
  ],
);

export const groupTypeReassignments = sqliteTable(
  "group_type_reassignments",
  {
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id),
    groupTypeIndex: integer("group_type_index").notNull(),
    fromType: text("from_type").notNull(),
    toType: text("to_type").notNull(),
    reassignedAt: time("reassigned_at").notNull(),
  },
  (table) => [
    primaryKey({
      name: "group_type_reassignments_pk",
      columns: [table.projectId, table.groupTypeIndex, table.reassignedAt],
    }),
  ],
);

export const groups = sqliteTable(
  "groups",
  {
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id),
    groupTypeIndex: integer("group_type_index").notNull(),
    groupKey: text("group_key").notNull(),
    groupProperties: json("group_properties").notNull().default({}),
    createdAt: time("created_at").notNull(),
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

export const errorTrackingReleases = sqliteTable(
  "error_tracking_releases",
  {
    id: uuid("id").notNull().default(randomUuid),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id),
    hashId: text("hash_id").notNull(),
    version: text("version").notNull(),
    project: text("project").notNull(),
    metadata: json("metadata"),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    uniqueIndex("error_tracking_releases_hash_idx").on(
      table.projectId,
      table.hashId,
    ),
  ],
);

export const errorTrackingSymbolSets = sqliteTable(
  "error_tracking_symbol_sets",
  {
    id: uuid("id").notNull().default(randomUuid),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id),
    ref: text("ref").notNull(),
    releaseId: uuid("release_id").references(() => errorTrackingReleases.id),
    storageKey: text("storage_key").notNull(),
    contentHash: text("content_hash"),
    contentLength: integer("content_length"),
    pendingKey: text("pending_key"),
    pendingLength: integer("pending_length"),
    uploadTokenHash: text("upload_token_hash"),
    uploadExpiresAt: time("upload_expires_at"),
    lastUsed: time("last_used"),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    uniqueIndex("error_tracking_symbol_sets_ref_idx").on(
      table.projectId,
      table.ref,
    ),
    index("error_tracking_symbol_sets_release_idx").on(table.releaseId),
  ],
);
