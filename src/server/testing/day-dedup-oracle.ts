import type { Fence } from "../../lake-scope/lake-scope.ts";
import type { ScopeRange } from "../storage/basin-scope.ts";
import { scopedEvents } from "../storage/basin-scope.ts";
import type { LakeRow } from "./day-dedup-fixture.ts";
import { DAY, T0, iso, loadLake, personless } from "./day-dedup-fixture.ts";

type Lake = ReturnType<typeof loadLake>;
const open: Lake[] = [];
export const closeLakes = () => {
  for (const lake of open.splice(0)) {
    lake.close();
  }
};
export const load = (rows: readonly LakeRow[]) => {
  const lake = loadLake(rows);
  open.push(lake);
  return lake;
};

const COLUMNS =
  "uuid, event, distinct_id, properties, timestamp, received_at, request_index";
export const range = (from: number, to: number) =>
  `select ${COLUMNS} from events
   where timestamp >= CAST('${iso(from)}' AS TIMESTAMP) and timestamp < CAST('${iso(to)}' AS TIMESTAMP)`;
export const ALL = `select ${COLUMNS} from events`;
export const COUNT = "select count(*) as n from events";
const dayCount = (from: number, to: number) =>
  `select count(*) as n from events where timestamp >= CAST('${iso(from)}' AS TIMESTAMP) and timestamp < CAST('${iso(to)}' AS TIMESTAMP)`;
export const bounds = (from: number, to: number): ScopeRange => ({
  lower: iso(from),
  upper: iso(to),
});

export const readDaily = (
  lake: Lake,
  fences: readonly Fence[],
  query: string,
  scope?: ScopeRange,
) => lake.query(scopedEvents(1, fences, query, { range: scope }));

const before = (left: string, right: string) => {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};
const order = (left: LakeRow, right: LakeRow) =>
  before(left.received_at, right.received_at) ||
  left.request_index - right.request_index ||
  before(left.distinct_id, right.distinct_id) ||
  before(left.timestamp, right.timestamp) ||
  before(left.ingest, right.ingest);

const hidden = (row: LakeRow, fences: readonly Fence[]) =>
  row.timestamp < (fences[0]?.floor ?? "") ||
  fences.some(
    (item) =>
      item.distinct_id === row.distinct_id &&
      item.cutoff !== null &&
      row.received_at <= item.cutoff,
  );

const keyOf = (row: Pick<LakeRow, "uuid" | "event">) =>
  JSON.stringify([row.uuid, row.event]);

const winners = (rows: readonly LakeRow[], perDay: boolean) => {
  const best = new Map<string, LakeRow>();
  for (const row of rows) {
    if (personless(row)) {
      continue;
    }
    const key = perDay
      ? JSON.stringify([row.uuid, row.event, row.timestamp.slice(0, 10)])
      : keyOf(row);
    const current = best.get(key);
    if (current === undefined || order(row, current) < 0) {
      best.set(key, row);
    }
  }
  return [...best.values()];
};

export const oracle = (
  rows: readonly LakeRow[],
  fences: readonly Fence[],
  perDay: boolean,
  span: readonly [number, number] = [
    Number.NEGATIVE_INFINITY,
    Number.POSITIVE_INFINITY,
  ],
) => {
  const erased = new Map<string, string>();
  for (const row of rows) {
    if (
      personless(row) ||
      !fences.some(
        (fence) =>
          fence.distinct_id === row.distinct_id &&
          fence.cutoff !== null &&
          row.received_at <= fence.cutoff,
      )
    ) {
      continue;
    }
    const key = keyOf(row);
    if (row.received_at < (erased.get(key) ?? "~")) {
      erased.set(key, row.received_at);
    }
  }
  return winners(rows, perDay).filter(
    (row) =>
      !hidden(row, fences) &&
      row.received_at < (erased.get(keyOf(row)) ?? "~") &&
      Date.parse(row.timestamp) >= span[0] &&
      Date.parse(row.timestamp) < span[1],
  );
};

const shown = (row: LakeRow) =>
  JSON.stringify({
    uuid: row.uuid,
    event: row.event,
    distinct_id: row.distinct_id,
    properties: row.properties,
    timestamp: row.timestamp,
    received_at: row.received_at,
    request_index: row.request_index,
  });
export const shownAll = (rows: readonly LakeRow[]) =>
  rows.map((row) => shown(row)).toSorted();

export const SEEDS = Array.from({ length: 16 }, (_entry, index) => index + 1);

export const event = (
  overrides: Partial<LakeRow> & { at: number },
): LakeRow => {
  const { at, ...rest } = overrides;
  return {
    uuid: "0193f6d2-7c1e-7000-8000-0000000000c1",
    event: "visit",
    distinct_id: "u1",
    properties: "{}",
    timestamp: iso(at),
    received_at: iso(at),
    request_index: 0,
    ingest: iso(at + 2000),
    ...rest,
  };
};
export const countOf = (rows: readonly Record<string, unknown>[]) =>
  Number(rows[0]?.["n"]);

export const MIDNIGHT = T0 + 20 * DAY;
export const dailyCount = (
  lake: Lake,
  fences: readonly Fence[],
  span?: readonly [number, number],
) =>
  span === undefined
    ? countOf(readDaily(lake, fences, COUNT))
    : countOf(
        readDaily(lake, fences, dayCount(...span), bounds(span[0], span[1])),
      );
