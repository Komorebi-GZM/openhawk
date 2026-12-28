import { createHash } from "node:crypto";

import { Effect, Schema } from "effect";

import { portableSql } from "./databases.ts";

const FOLD_TABLES = [
  "basin_cursor",
  "basin_erasure",
  "basin_fold_quarantine",
  "basin_hidden_receipts",
  "basin_identity_outbox",
  "basin_identity_state",
  "basin_lanes",
  "basin_receipt_window",
  "basin_receipts",
  "basin_retention",
  "error_issues",
  "error_tracking_symbol_sets",
  "event_counts",
  "group_type_mappings",
  "group_type_reassignments",
  "groups",
  "person_distinct_ids",
  "persons",
  "project_arrivals",
  "property_types",
  "replay_erasures",
  "session_recording_blocks",
  "session_recordings",
] as const;
type FoldTable = (typeof FOLD_TABLES)[number];

type Columns = Partial<Record<FoldTable, readonly string[]>>;

const GENERATED: Columns = {
  basin_fold_quarantine: ["error"],
  error_issues: ["id"],
  error_tracking_symbol_sets: ["id"],
  person_distinct_ids: ["seq"],
  persons: ["pk"],
};

const JSON_COLUMNS = new Set([
  "event_cutoffs",
  "group_properties",
  "next",
  "position",
  "properties",
  "retired_keys",
  "retired_through",
  "snapshot_uuids",
  "span",
  "state",
]);

const parsed = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const isRow = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

const CLOCK_SLACK_MS = 60_000;

const plain =
  (since: number, until: number) =>
  (value: unknown): unknown => {
    if (typeof value === "boolean") {
      return String(Number(value));
    }
    if (typeof value === "number" || typeof value === "bigint") {
      return String(value);
    }
    if (Array.isArray(value)) {
      return value.map((item) => plain(since, until)(item));
    }
    const time = value instanceof Date ? value.toISOString() : value;
    if (typeof time !== "string" || !/^\d{4}-.*\dZ$/u.test(time)) {
      return time;
    }
    const at = Date.parse(time);
    return at >= since - CLOCK_SLACK_MS && at <= until + CLOCK_SLACK_MS
      ? "while the test ran"
      : time;
  };

const LONG_TEXT = 200;

const sorted = (value: unknown): unknown => {
  if (typeof value === "string" && value.length > LONG_TEXT) {
    return `${value.length} characters ${createHash("sha256").update(value).digest("hex")}`;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sorted(item));
  }
  return isRow(value)
    ? Object.entries(value)
        .toSorted(([left], [right]) => (left < right ? -1 : 1))
        .map(([key, item]) => [key, sorted(item)])
    : value;
};

const json = (value: unknown, comparable: (item: unknown) => unknown) => {
  const held = typeof value === "string" ? parsed(value) : value;
  return Array.isArray(held) ? comparable(held) : sorted(held);
};

const rowsOf = Effect.fn("rowsOf")(function* rowsOf(
  table: FoldTable,
  since: number,
) {
  const rows = yield* portableSql(`select * from ${table}`);
  const comparable = plain(since, Date.now());
  const ignored = new Set(GENERATED[table]);
  return rows
    .filter((row) => isRow(row))
    .map((row) =>
      Object.fromEntries(
        Object.entries(row)
          .filter(([column]) => !ignored.has(column))
          .map(([column, value]) => [
            column,
            JSON_COLUMNS.has(column)
              ? json(value, comparable)
              : comparable(value),
          ]),
      ),
    )
    .map((row) => ({ row, key: JSON.stringify(sorted(row)) }))
    .toSorted((left, right) => (left.key < right.key ? -1 : 1))
    .map(({ row }) => row);
});

export const foldState = (since: number) =>
  Effect.map(
    Effect.forEach(FOLD_TABLES, (table) =>
      Effect.map(rowsOf(table, since), (rows) => [table, rows] as const),
    ),
    (tables) => Object.fromEntries(tables),
  );
