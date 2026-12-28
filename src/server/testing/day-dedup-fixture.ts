import { LAKE_EVENTS } from "../../cloud/lake/lake.ts";
import type { Fence } from "../../lake-scope/lake-scope.ts";
import { standInLake } from "./identity-build-sql.ts";

export const DAY = 86_400_000;
export const T0 = Date.parse("2026-11-01T00:00:00.000Z");
export const iso = (ms: number) =>
  `${new Date(ms).toISOString().slice(0, 23)}000Z`;

export interface LakeRow {
  uuid: string;
  event: string;
  distinct_id: string;
  properties: string;
  timestamp: string;
  received_at: string;
  request_index: number;
  ingest: string;
}

const mulberry32 = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d_2b_79_f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
};

export const personless = (row: LakeRow) =>
  row.event === "$identify" && row.properties.includes("false");

export const fence = (
  distinctId: string,
  cutoff: number,
  floor = T0 + 5 * DAY,
): Fence => ({
  distinct_id: distinctId,
  cutoff: iso(cutoff),
  floor: iso(floor),
  days: 30,
  expired: null,
  incarnation: "v1",
});
export const FENCES: Fence[] = [
  fence("u3", T0 + 20 * DAY),
  fence("u7-renamed", T0 + 35 * DAY),
];
export const NO_FENCE: Fence[] = [
  {
    distinct_id: null,
    cutoff: null,
    floor: iso(T0 - 400 * DAY),
    days: 3650,
    expired: null,
    incarnation: "v1",
  },
];

export const RANGES: readonly (readonly [number, number])[] = [
  [T0 - 200 * DAY, T0 + 60 * DAY],
  [T0 + 10 * DAY, T0 + 11 * DAY],
  [T0 + 19.5 * DAY, T0 + 22 * DAY],
  [T0 + 30 * DAY, T0 + 45 * DAY],
  [T0 - 5 * DAY, T0 + 3 * DAY],
];

export const makeLake = (seed: number, keys: number): LakeRow[] => {
  const next = mulberry32(seed);
  const pick = <Item>(items: readonly [Item, ...Item[]]): Item =>
    items[Math.floor(next() * items.length)] ?? items[0];
  const copies: { row: LakeRow; at: number }[] = [];
  for (let key = 0; key < keys; key += 1) {
    const uuid = `0193f6d2-7c1e-7000-8000-${String(key).padStart(12, "0")}`;
    const event = pick(["visit", "visit", "signup", "$identify"]);
    const actor = `u${Math.floor(next() * 12)}`;
    const born = T0 + Math.floor(next() * 40 * DAY);
    const count = pick([1, 1, 1, 2, 2, 3, 4]);
    let received = born + Math.floor(next() * 5000);
    for (let copy = 0; copy < count; copy += 1) {
      received += pick([1000, 30_000, 3_600_000, DAY, 3 * DAY, 9 * DAY]);
      const skew = pick([0, 0, -400, 7_200_000, -DAY / 2, -150 * DAY]);
      const row: LakeRow = {
        uuid,
        event,
        distinct_id: next() < 0.15 ? `${actor}-renamed` : actor,
        properties:
          event === "$identify" && next() < 0.3
            ? '{"$process_person_profile":false}'
            : `{"copy":${copy}}`,
        timestamp: iso(born + skew),
        received_at: iso(received),
        request_index: Math.floor(next() * 3),
        ingest: "",
      };
      copies.push({ row, at: received + Math.floor(next() * 20_000) });
      if (next() < 0.08) {
        copies.push({ row: { ...row }, at: received + 60_000 });
      }
    }
  }
  copies.sort(
    (left, right) =>
      left.row.received_at.localeCompare(right.row.received_at) ||
      left.row.request_index - right.row.request_index ||
      left.at - right.at,
  );
  let last = 0;
  const rows: LakeRow[] = [];
  for (const { row, at } of copies) {
    last = Math.max(last + 1, at);
    rows.push(Object.assign(row, { ingest: iso(last) }));
  }
  return rows;
};

export const loadLake = (rows: readonly LakeRow[]) => {
  const lake = standInLake();
  const insert = lake.db.prepare(
    `INSERT INTO ${LAKE_EVENTS} (project_id,uuid,event,distinct_id,properties,timestamp,received_at,session_id,fingerprint,kind,request_index,__ingest_ts) VALUES (1,?,?,?,?,?,?,NULL,NULL,'event',?,?)`,
  );
  for (const row of rows) {
    insert.run(
      row.uuid,
      row.event,
      row.distinct_id,
      row.properties,
      row.timestamp,
      row.received_at,
      row.request_index,
      row.ingest,
    );
  }
  lake.db.exec(
    `INSERT INTO ${LAKE_EVENTS} SELECT 2,uuid,event,distinct_id,properties,timestamp,received_at,session_id,fingerprint,kind,request_index,__ingest_ts,process_person FROM ${LAKE_EVENTS} WHERE project_id = 1`,
  );
  return lake;
};

export const sortedRows = (rows: readonly Record<string, unknown>[]) =>
  rows.map((row) => JSON.stringify(row)).toSorted();
