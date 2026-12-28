import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

import { projects } from "./core.ts";

export const basinReceipts = pgTable(
  "basin_receipts",
  {
    projectId: bigint("project_id", { mode: "number" })
      .notNull()
      .references(() => projects.id),
    uuid: uuid("uuid").notNull(),
    event: text("event").notNull(),
    utcDay: integer("utc_day").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
    slot: smallint("slot").notNull(),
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

export const basinReceiptWindow = pgTable(
  "basin_receipt_window",
  {
    id: integer("id").primaryKey(),
    currentSlot: smallint("current_slot").notNull(),
    rotatedAt: timestamp("rotated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check("basin_receipt_window_one", sql`${table.id} = 1`),
    check("basin_receipt_window_slot", sql`${table.currentSlot} IN (0, 1)`),
  ],
);

export const basinHiddenReceipts = pgTable(
  "basin_hidden_receipts",
  {
    projectId: bigint("project_id", { mode: "number" })
      .notNull()
      .references(() => projects.id),
    uuid: uuid("uuid").notNull(),
    event: text("event").notNull(),
    hideAfter: timestamp("hide_after", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.uuid, table.event] }),
  ],
);

export const basinIdentityState = pgTable("basin_identity_state", {
  projectId: bigint("project_id", { mode: "number" })
    .primaryKey()
    .references(() => projects.id),
  head: bigint("head", { mode: "number" }).notNull().default(0),
  erasureEpoch: bigint("erasure_epoch", { mode: "number" })
    .notNull()
    .default(0),
  published: bigint("published", { mode: "number" }).notNull().default(0),
  publishedAt: timestamp("published_at", { withTimezone: true }),
  buildId: text("build_id"),
  buildBatch: integer("build_batch").notNull().default(0),
  buildClaimed: integer("build_claimed").notNull().default(0),
  buildRows: bigint("build_rows", { mode: "number" }).notNull().default(0),
  buildChecksum: bigint("build_checksum", { mode: "number" })
    .notNull()
    .default(0),
  buildBaseRows: bigint("build_base_rows", { mode: "number" })
    .notNull()
    .default(0),
  buildBaseChecksum: bigint("build_base_checksum", { mode: "number" })
    .notNull()
    .default(0),
  pendingId: text("pending_id"),
  pendingBatch: integer("pending_batch").notNull().default(0),
  pendingRows: bigint("pending_rows", { mode: "number" }).notNull().default(0),
  pendingChecksum: bigint("pending_checksum", { mode: "number" })
    .notNull()
    .default(0),
  pendingAliases: bigint("pending_aliases", { mode: "number" })
    .notNull()
    .default(0),
  pendingPublished: bigint("pending_published", { mode: "number" })
    .notNull()
    .default(0),
  pendingAt: timestamp("pending_at", { withTimezone: true }),
  buildBaseAt: timestamp("build_base_at", { withTimezone: true }),
  buildDeltaFiles: integer("build_delta_files").notNull().default(0),
  buildDeltaBytes: bigint("build_delta_bytes", { mode: "number" })
    .notNull()
    .default(0),
  pendingFiles: integer("pending_files").notNull().default(0),
  pendingBytes: bigint("pending_bytes", { mode: "number" })
    .notNull()
    .default(0),
});

export const basinIdentityCandidates = pgTable("basin_identity_candidates", {
  projectId: bigint("project_id", { mode: "number" })
    .primaryKey()
    .references(() => projects.id),
  buildId: text("build_id").notNull(),
  capture: bigint("capture", { mode: "number" }).notNull(),
  stage: text("stage").notNull().default("writing"),
  resumeAfter: text("resume_after"),
  catchupTarget: bigint("catchup_target", { mode: "number" })
    .notNull()
    .default(0),
  baseRows: bigint("base_rows", { mode: "number" }).notNull().default(0),
  baseChecksum: bigint("base_checksum", { mode: "number" })
    .notNull()
    .default(0),
  batch: integer("batch").notNull().default(0),
  claimed: integer("claimed").notNull().default(0),
  rows: bigint("rows", { mode: "number" }).notNull().default(0),
  checksum: bigint("checksum", { mode: "number" }).notNull().default(0),
  covered: bigint("covered", { mode: "number" }).notNull().default(0),
  deltaFiles: integer("delta_files").notNull().default(0),
  deltaBytes: bigint("delta_bytes", { mode: "number" }).notNull().default(0),
  pendingBatch: integer("pending_batch").notNull().default(0),
  pendingRows: bigint("pending_rows", { mode: "number" }).notNull().default(0),
  pendingChecksum: bigint("pending_checksum", { mode: "number" })
    .notNull()
    .default(0),
  pendingAliases: bigint("pending_aliases", { mode: "number" })
    .notNull()
    .default(0),
  pendingCovered: bigint("pending_covered", { mode: "number" })
    .notNull()
    .default(0),
  pendingFiles: integer("pending_files").notNull().default(0),
  pendingBytes: bigint("pending_bytes", { mode: "number" })
    .notNull()
    .default(0),
  pendingAt: timestamp("pending_at", { withTimezone: true }),
  losses: integer("losses").notNull().default(0),
  worker: text("worker"),
  workerUntil: timestamp("worker_until", { withTimezone: true }),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  leaseFrom: timestamp("lease_from", { withTimezone: true }),
});

export const basinIdentityBuilds = pgTable(
  "basin_identity_builds",
  {
    projectId: bigint("project_id", { mode: "number" })
      .notNull()
      .references(() => projects.id),
    buildId: text("build_id").notNull(),
    state: text("state").notNull(),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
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

export const basinIdentityPins = pgTable(
  "basin_identity_pins",
  {
    projectId: bigint("project_id", { mode: "number" })
      .notNull()
      .references(() => projects.id),
    pinId: text("pin_id").notNull(),
    buildId: text("build_id").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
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

export const querySlots = pgTable(
  "query_slots",
  {
    projectId: bigint("project_id", { mode: "number" }).notNull(),
    lane: text("lane").notNull(),
    slot: integer("slot").notNull(),
    holder: uuid("holder").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.lane, table.slot] }),
  ],
);

export const basinIdentityOutbox = pgTable(
  "basin_identity_outbox",
  {
    projectId: bigint("project_id", { mode: "number" })
      .notNull()
      .references(() => projects.id),
    distinctId: text("distinct_id").notNull(),
    seq: bigint("seq", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.distinctId] }),
    index("basin_identity_outbox_seq_idx").on(table.projectId, table.seq),
  ],
);

export const basinCursor = pgTable("basin_cursor", {
  id: integer("id").primaryKey(),
  state: jsonb("state").notNull(),
});

export const basinLanes = pgTable("basin_lanes", {
  projectId: bigint("project_id", { mode: "number" }).primaryKey(),
  state: jsonb("state").notNull(),
  failures: integer("failures").notNull().default(0),
  error: text("error"),
  blockedSince: timestamp("blocked_since", { withTimezone: true }),
});

export const basinFoldStatus = pgTable("basin_fold_status", {
  id: integer("id").primaryKey(),
  failures: integer("failures").notNull(),
  error: text("error").notNull(),
  cursor: jsonb("cursor"),
  blockedSince: timestamp("blocked_since", { withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});

export const basinFoldQuarantine = pgTable(
  "basin_fold_quarantine",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    projectId: bigint("project_id", { mode: "number" }).notNull(),
    position: jsonb("position"),
    next: jsonb("next").notNull(),
    span: jsonb("span"),
    rows: integer("rows").notNull(),
    sqlstate: text("sqlstate"),
    error: text("error").notNull(),
    quarantinedAt: timestamp("quarantined_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [index("basin_fold_quarantine_project_idx").on(table.projectId)],
);

export const basinErasure = pgTable(
  "basin_erasure",
  {
    projectId: bigint("project_id", { mode: "number" }).notNull(),
    distinctId: text("distinct_id").notNull(),
    cutoffReceivedAt: timestamp("cutoff_received_at", { withTimezone: true }),
    profilesThrough: timestamp("profiles_through", { withTimezone: true }),
    recordingsThrough: timestamp("recordings_through", { withTimezone: true }),
    profileGeneration: integer("profile_generation").notNull().default(0),
    retiredThrough: timestamp("retired_through", { withTimezone: true })
      .array()
      .notNull()
      .default(sql`'{}'::timestamptz[]`),
    retiredKeys: text("retired_keys")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    eventCutoffs: timestamp("event_cutoffs", { withTimezone: true })
      .array()
      .notNull()
      .default(sql`'{}'::timestamptz[]`),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.distinctId] }),
    check(
      "basin_erasure_retired",
      sql`cardinality(${table.retiredThrough}) = cardinality(${table.retiredKeys}) and cardinality(${table.retiredThrough}) = ${table.profileGeneration}`,
    ),
  ],
);

export const eventDeletions = pgTable(
  "event_deletions",
  {
    projectId: bigint("project_id", { mode: "number" }).notNull(),
    personId: uuid("person_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    deleteVerifiedAt: timestamp("delete_verified_at", { withTimezone: true }),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.personId] })],
);

export const eventErasureRun = pgTable("event_erasure_run", {
  id: integer("id").primaryKey(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  coversThrough: timestamp("covers_through", { withTimezone: true }).notNull(),
  sourcePath: text("source_path"),
  sourceToken: text("source_token"),
  cleanSequence: bigint("clean_sequence", { mode: "number" }),
});

export const eventErasureFiles = pgTable(
  "event_erasure_files",
  {
    path: text("path").primaryKey(),
    state: text("state").notNull(),
  },
  (table) => [
    index("event_erasure_files_tag_idx").on(
      sql`(${table.state}::jsonb ->> '_tag')`,
      table.path,
    ),
  ],
);

export const basinRetention = pgTable("basin_retention", {
  projectId: bigint("project_id", { mode: "number" }).primaryKey(),
  expiredBefore: timestamp("expired_before", { withTimezone: true }),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
});
