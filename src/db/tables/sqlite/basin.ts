import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

import { projects } from "./core.ts";
import { now, time, times } from "./time.ts";

const json = (name: string) => text(name, { mode: "json" });

const uuid = (name: string) => text(name);

export const basinReceipts = sqliteTable(
  "basin_receipts",
  {
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id),
    uuid: uuid("uuid").notNull(),
    event: text("event").notNull(),
    utcDay: integer("utc_day").notNull(),
    receivedAt: time("received_at").notNull(),
    slot: integer("slot").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.projectId,
        table.uuid,
        table.event,
        table.utcDay,
        table.slot,
      ],
    }),
  ],
);

export const basinReceiptWindow = sqliteTable(
  "basin_receipt_window",
  {
    id: integer("id").primaryKey(),
    currentSlot: integer("current_slot").notNull(),
    rotatedAt: time("rotated_at").notNull(),
  },
  (table) => [
    check("basin_receipt_window_one", sql`${table.id} = 1`),
    check("basin_receipt_window_slot", sql`${table.currentSlot} IN (0, 1)`),
  ],
);

export const basinHiddenReceipts = sqliteTable(
  "basin_hidden_receipts",
  {
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id),
    uuid: uuid("uuid").notNull(),
    event: text("event").notNull(),
    hideAfter: time("hide_after").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.uuid, table.event] }),
  ],
);

export const basinIdentityState = sqliteTable("basin_identity_state", {
  projectId: integer("project_id")
    .primaryKey()
    .references(() => projects.id),
  head: integer("head").notNull().default(0),
  erasureEpoch: integer("erasure_epoch").notNull().default(0),
  published: integer("published").notNull().default(0),
  publishedAt: time("published_at"),
  buildId: text("build_id"),
  buildBatch: integer("build_batch").notNull().default(0),
  buildClaimed: integer("build_claimed").notNull().default(0),
  buildRows: integer("build_rows").notNull().default(0),
  buildChecksum: integer("build_checksum").notNull().default(0),
  buildBaseRows: integer("build_base_rows").notNull().default(0),
  buildBaseChecksum: integer("build_base_checksum").notNull().default(0),
  pendingId: text("pending_id"),
  pendingBatch: integer("pending_batch").notNull().default(0),
  pendingRows: integer("pending_rows").notNull().default(0),
  pendingChecksum: integer("pending_checksum").notNull().default(0),
  pendingAliases: integer("pending_aliases").notNull().default(0),
  pendingPublished: integer("pending_published").notNull().default(0),
  pendingAt: time("pending_at"),
  buildBaseAt: time("build_base_at"),
  buildDeltaFiles: integer("build_delta_files").notNull().default(0),
  buildDeltaBytes: integer("build_delta_bytes").notNull().default(0),
  pendingFiles: integer("pending_files").notNull().default(0),
  pendingBytes: integer("pending_bytes").notNull().default(0),
});

export const basinIdentityCandidates = sqliteTable(
  "basin_identity_candidates",
  {
    projectId: integer("project_id")
      .primaryKey()
      .references(() => projects.id),
    buildId: text("build_id").notNull(),
    capture: integer("capture").notNull(),
    stage: text("stage").notNull().default("writing"),
    resumeAfter: text("resume_after"),
    catchupTarget: integer("catchup_target").notNull().default(0),
    baseRows: integer("base_rows").notNull().default(0),
    baseChecksum: integer("base_checksum").notNull().default(0),
    batch: integer("batch").notNull().default(0),
    claimed: integer("claimed").notNull().default(0),
    rows: integer("rows").notNull().default(0),
    checksum: integer("checksum").notNull().default(0),
    covered: integer("covered").notNull().default(0),
    deltaFiles: integer("delta_files").notNull().default(0),
    deltaBytes: integer("delta_bytes").notNull().default(0),
    pendingBatch: integer("pending_batch").notNull().default(0),
    pendingRows: integer("pending_rows").notNull().default(0),
    pendingChecksum: integer("pending_checksum").notNull().default(0),
    pendingAliases: integer("pending_aliases").notNull().default(0),
    pendingCovered: integer("pending_covered").notNull().default(0),
    pendingFiles: integer("pending_files").notNull().default(0),
    pendingBytes: integer("pending_bytes").notNull().default(0),
    pendingAt: time("pending_at"),
    losses: integer("losses").notNull().default(0),
    worker: text("worker"),
    workerUntil: time("worker_until"),
    leaseUntil: time("lease_until"),
    leaseFrom: time("lease_from"),
  },
);

export const basinIdentityBuilds = sqliteTable(
  "basin_identity_builds",
  {
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id),
    buildId: text("build_id").notNull(),
    state: text("state").notNull(),
    retiredAt: time("retired_at"),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.buildId] }),
    index("basin_identity_builds_state_idx").on(table.state, table.retiredAt),
    check(
      "basin_identity_builds_retired",
      sql`${table.state} <> 'retired' or ${table.retiredAt} is not null`,
    ),
  ],
);

export const basinIdentityPins = sqliteTable(
  "basin_identity_pins",
  {
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id),
    pinId: text("pin_id").notNull(),
    buildId: text("build_id").notNull(),
    expiresAt: time("expires_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.pinId] }),
    index("basin_identity_pins_build_idx").on(
      table.projectId,
      table.buildId,
      table.expiresAt,
    ),
  ],
);

export const querySlots = sqliteTable(
  "query_slots",
  {
    projectId: integer("project_id").notNull(),
    lane: text("lane").notNull(),
    slot: integer("slot").notNull(),
    holder: text("holder").notNull(),
    expiresAt: time("expires_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.lane, table.slot] }),
  ],
);

export const basinIdentityOutbox = sqliteTable(
  "basin_identity_outbox",
  {
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id),
    distinctId: text("distinct_id").notNull(),
    seq: integer("seq").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.distinctId] }),
    index("basin_identity_outbox_seq_idx").on(table.projectId, table.seq),
  ],
);

export const basinCursor = sqliteTable("basin_cursor", {
  id: integer("id").primaryKey(),
  state: json("state").notNull(),
});

export const basinLanes = sqliteTable("basin_lanes", {
  projectId: integer("project_id").primaryKey(),
  state: json("state").notNull(),
  failures: integer("failures").notNull().default(0),
  error: text("error"),
  blockedSince: time("blocked_since"),
  parts: integer("parts").notNull().default(0),
});

export const basinFoldStatus = sqliteTable("basin_fold_status", {
  id: integer("id").primaryKey(),
  failures: integer("failures").notNull(),
  error: text("error").notNull(),
  cursor: json("cursor"),
  blockedSince: time("blocked_since").notNull(),
  updatedAt: time("updated_at").notNull(),
});

export const basinFoldQuarantine = sqliteTable(
  "basin_fold_quarantine",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id").notNull(),
    position: json("position"),
    next: json("next").notNull(),
    span: json("span"),
    rows: integer("rows").notNull(),
    sqlstate: text("sqlstate"),
    error: text("error").notNull(),
    quarantinedAt: time("quarantined_at").default(now).notNull(),
  },
  (table) => [index("basin_fold_quarantine_project_idx").on(table.projectId)],
);

export const basinErasure = sqliteTable(
  "basin_erasure",
  {
    projectId: integer("project_id").notNull(),
    distinctId: text("distinct_id").notNull(),
    cutoffReceivedAt: time("cutoff_received_at"),
    profilesThrough: time("profiles_through"),
    recordingsThrough: time("recordings_through"),
    profileGeneration: integer("profile_generation").notNull().default(0),
    retiredThrough: times("retired_through")
      .notNull()
      .default(sql`'[]'`),
    retiredKeys: json("retired_keys").$type<string[]>().notNull().default([]),
    eventCutoffs: times("event_cutoffs")
      .notNull()
      .default(sql`'[]'`),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.distinctId] }),
    check(
      "basin_erasure_retired",
      sql`json_type(${table.retiredThrough}) = 'array' and json_type(${table.retiredKeys}) = 'array' and json_array_length(${table.retiredThrough}) = json_array_length(${table.retiredKeys}) and json_array_length(${table.retiredThrough}) = ${table.profileGeneration}`,
    ),
  ],
);

export const eventDeletions = sqliteTable(
  "event_deletions",
  {
    projectId: integer("project_id").notNull(),
    personId: uuid("person_id").notNull(),
    createdAt: time("created_at").notNull(),
    deleteVerifiedAt: time("delete_verified_at"),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.personId] })],
);

export const eventErasureRun = sqliteTable("event_erasure_run", {
  id: integer("id").primaryKey(),
  startedAt: time("started_at").notNull(),
  finishedAt: time("finished_at"),
  coversThrough: time("covers_through").notNull(),
  sourcePath: text("source_path"),
  sourceToken: text("source_token"),
  cleanSequence: integer("clean_sequence"),
});

export const eventErasureFiles = sqliteTable(
  "event_erasure_files",
  {
    path: text("path").notNull(),
    state: text("state").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.path] }),
    index("event_erasure_files_tag_idx").on(
      sql`json_extract(${table.state}, '$._tag')`,
      table.path,
    ),
  ],
);

export const basinRetention = sqliteTable("basin_retention", {
  projectId: integer("project_id").primaryKey(),
  expiredBefore: time("expired_before"),
  deletedAt: time("deleted_at"),
});
