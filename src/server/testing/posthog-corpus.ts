import { Schema } from "effect";

import corpus from "../hawkql/testing/posthog-query-corpus.json" with { type: "json" };
import type { StreamRecord } from "../storage/stream-record.ts";

const CorpusCase = Schema.Struct({
  id: Schema.String,
  source: Schema.String,
  query: Schema.String,
  seed: Schema.String,
  now: Schema.String,
  ordered: Schema.Boolean,
  rows: Schema.Array(Schema.Array(Schema.Unknown)),
  note: Schema.optionalKey(Schema.String),
});

export type CorpusCase = typeof CorpusCase.Type;

const SeedEvent = Schema.Struct({
  event: Schema.String,
  distinct_id: Schema.String,
  properties: Schema.Record(Schema.String, Schema.Unknown),
  timestamp: Schema.String,
  project: Schema.optionalKey(Schema.Number),
  uuid: Schema.optionalKey(Schema.String),
});

const Corpus = Schema.Struct({
  seeds: Schema.Record(Schema.String, Schema.Array(SeedEvent)),
  cases: Schema.Array(CorpusCase),
});

const { seeds: SEEDS, cases } = Schema.decodeUnknownSync(Corpus)(corpus);

export const CASES = cases;

const micros = (iso: string) => iso.replace(/(?:\.\d+)?Z$/u, ".000000Z");

export const seedRecords = (
  seed: string,
  projectOf: (index: number) => number,
): StreamRecord[] =>
  (SEEDS[seed] ?? []).map((row, index) => {
    const session = row.properties["$session_id"];
    return {
      project_id: projectOf(row.project ?? 1),
      uuid:
        row.uuid ??
        `0193f6d2-7c1e-7000-8000-${String(index + 1).padStart(12, "0")}`,
      event: row.event,
      distinct_id: row.distinct_id,
      properties: JSON.stringify(row.properties),
      timestamp: micros(row.timestamp),
      received_at: micros(row.timestamp),
      kind: "event",
      session_id: typeof session === "string" ? session : null,
      request_index: 0,
    };
  });

const same = (expected: unknown, actual: unknown): boolean => {
  if (typeof expected === "number") {
    const value = typeof actual === "boolean" ? Number(actual) : actual;
    return typeof value === "number" && Math.abs(value - expected) < 1e-9;
  }
  if (
    typeof expected === "object" &&
    expected !== null &&
    "$uuid" in expected
  ) {
    return (
      typeof actual === "string" &&
      actual.toLowerCase() === String(expected.$uuid).toLowerCase()
    );
  }
  return actual === expected;
};

const sameRow = (expected: readonly unknown[], actual: readonly unknown[]) =>
  expected.length === actual.length &&
  expected.every((cell, at) => same(cell, actual[at]));

const sameRows = (
  expected: readonly (readonly unknown[])[],
  actual: readonly (readonly unknown[])[],
) =>
  expected.length === actual.length &&
  expected.every((row, index) => sameRow(row, actual[index] ?? []));

const sameRowsInAnyOrder = (
  expected: readonly (readonly unknown[])[],
  actual: readonly (readonly unknown[])[],
) => {
  const left = [...actual];
  return (
    expected.length === actual.length &&
    expected.every((row) => {
      const at = left.findIndex((candidate) => sameRow(row, candidate));
      return at !== -1 && left.splice(at, 1).length === 1;
    })
  );
};

export const matches = (
  item: CorpusCase,
  rows: readonly (readonly unknown[])[],
): boolean =>
  item.ordered
    ? sameRows(item.rows, rows)
    : sameRowsInAnyOrder(item.rows, rows);
