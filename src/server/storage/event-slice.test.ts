import { randomBytes } from "node:crypto";

import { expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { eventLake } from "../testing/event-lake.ts";
import { eventColumns } from "../testing/fold-lake.ts";
import { pagedParquet } from "../testing/paged-parquet.ts";
import { erasedRows } from "./erased-rows.ts";
import { erasedIn, openFile } from "./event-file-rows.ts";
import type { EventLake } from "./event-files.ts";
import { SLICE_LIMITS, writeSlice } from "./event-slice.ts";

const MIB = 1024 * 1024;
const ROWS = 450;
const EVENT_BYTES = 64 * 1024;
const PERSON = "actor3";

const erasing = (distinctId: string) =>
  erasedRows(
    [{ projectId: 1, distinctId, through: "2026-12-21T00:00:00.000000Z" }],
    [],
  );

const ERASED = erasing(PERSON);

const readsOf = (lake: EventLake, source: string) => {
  const reads: number[] = [];
  const tracked: EventLake = {
    ...lake,
    read: (path, offset, length) => {
      if (path === source) {
        reads.push(length);
      }
      return lake.read(path, offset, length);
    },
  };
  return { reads, tracked };
};

const halfSize = () => "x".repeat(EVENT_BYTES / 2);

type Paging = Parameters<typeof pagedParquet>[2];

const fileOf = (
  rows: number,
  columns: Readonly<Record<string, (index: number) => unknown>>,
  paging: Paging,
) =>
  pagedParquet(
    rows,
    Object.entries(columns).map(([name, column]) => ({
      name,
      data: Array.from({ length: rows }, (_value, index) => column(index)),
      nullable: false,
    })),
    paging,
  );

const largeEvents = (pad: (index: number) => string, paging: Paging) =>
  fileOf(
    ROWS,
    {
      ...eventColumns(0),
      properties: (index) => JSON.stringify({ value: index, pad: pad(index) }),
    },
    paging,
  );

const stored = (lake: EventLake, path: string, data: ArrayBuffer) =>
  Effect.gen(function* () {
    const upload = yield* lake.upload(path);
    yield* upload.part(new Uint8Array(data));
    yield* upload.complete;
    return yield* openFile(lake, path, data.byteLength);
  });

const allRows = (lake: EventLake, path: string, size: number) =>
  Effect.gen(function* () {
    const file = yield* openFile(lake, path, size);
    const found: Record<string, unknown>[] = [];
    while (found.length < file.rows) {
      for (const row of yield* file.rowsAt(found.length, file.rows)) {
        found.push(row);
      }
    }
    return { file, found };
  });

it.effect.each([
  {
    name: "that don't compress",
    pad: () => randomBytes(EVENT_BYTES / 2).toString("hex"),
    keyedRows: 0,
  },
  {
    name: "that compress to almost nothing",
    pad: () => "x".repeat(EVENT_BYTES),
    keyedRows: 0,
  },
  {
    name: "in a large dictionary",
    pad: () => "x".repeat(EVENT_BYTES),
    keyedRows: 150,
  },
])(
  "rewrites a file of very large events $name in small pieces",
  ({ pad, keyedRows }) =>
    Effect.gen(function* () {
      const { lake, metadata } = eventLake();
      const { data } = largeEvents(pad, { pageRows: 150, keyedRows });
      const folder = `${metadata().location}/data`;
      const source = `${folder}/source.parquet`;
      const { reads, tracked } = readsOf(lake, source);
      const file = yield* stored(tracked, source, data);
      const path = `${folder}/written.parquet`;
      const done = yield* writeSlice(tracked, metadata(), file, {
        from: 0,
        path,
        rows: ROWS,
        erased: ERASED,
        limits: SLICE_LIMITS,
      });
      const before = yield* allRows(lake, source, data.byteLength);
      const after = yield* allRows(lake, path, done.size);
      expect(done.to).toBe(ROWS);
      expect(after.found).toEqual(
        before.found.filter((row) => row["distinct_id"] !== PERSON),
      );
      expect(after.found).toHaveLength(done.kept);
      expect(Math.max(...reads)).toBeLessThanOrEqual(2 * MIB);
      for (const group of after.file.metadata.row_groups) {
        const properties = group.columns.find(
          ({ meta_data: meta }) => meta?.path_in_schema[0] === "properties",
        );
        expect(
          Number(properties?.meta_data?.total_uncompressed_size),
        ).toBeLessThanOrEqual(9 * MIB);
      }
    }),
  60_000,
);

it.effect.each(["distinct_id", "uuid"])(
  "keeps every other event whole when the page index of %s is wrong",
  (column) =>
    Effect.gen(function* () {
      const { lake, metadata } = eventLake();
      const paging = { pageRows: ROWS / 2, keyedRows: 0 };
      const folder = `${metadata().location}/data`;
      const sound = `${folder}/sound.parquet`;
      const damaged = `${folder}/damaged.parquet`;
      const intact = largeEvents(halfSize, paging).data;
      yield* stored(lake, sound, intact);
      const file = yield* stored(
        lake,
        damaged,
        largeEvents(halfSize, {
          ...paging,
          index: (name, locations) =>
            name === column
              ? locations.map((location) => ({
                  ...location,
                  ...locations[0],
                  first_row_index: location.first_row_index,
                }))
              : locations,
        }).data,
      );
      const path = `${folder}/written.parquet`;
      const done = yield* writeSlice(lake, metadata(), file, {
        from: 0,
        path,
        rows: ROWS,
        erased: ERASED,
        limits: SLICE_LIMITS,
      });
      const before = yield* allRows(lake, sound, intact.byteLength);
      const after = yield* allRows(lake, path, done.size);
      expect(after.found).toEqual(
        before.found.filter((row) => row["distinct_id"] !== PERSON),
      );
    }),
  60_000,
);

it.effect(
  "looks for deleted people in small reads",
  () =>
    Effect.gen(function* () {
      const { lake, metadata } = eventLake();
      const rows = 40_000;
      const last = "last";
      const { data } = fileOf(
        rows,
        {
          ...eventColumns(0),
          distinct_id: (index) =>
            index === rows - 1 ? last : randomBytes(200).toString("hex"),
        },
        { pageRows: 1024, keyedRows: 0 },
      );
      const path = `${metadata().location}/data/ids.parquet`;
      const { reads, tracked } = readsOf(lake, path);
      const file = yield* stored(tracked, path, data);
      expect((yield* erasedIn(file, erasing(last))).projects).toEqual([1]);
      expect(Math.max(...reads)).toBeLessThanOrEqual(2 * MIB);
    }),
  60_000,
);

it.effect("doesn't call a large file clean when it lacks a column", () =>
  Effect.gen(function* () {
    const { lake, metadata } = eventLake();
    const { received_at: _missing, ...columns } = eventColumns(0);
    const { data } = fileOf(
      ROWS,
      { ...columns, properties: halfSize },
      { pageRows: 150, keyedRows: 0 },
    );
    const path = `${metadata().location}/data/short.parquet`;
    const file = yield* stored(lake, path, data);
    const failed = yield* Effect.flip(erasedIn(file, ERASED));
    expect(failed.message).toContain(path);
  }),
);
