import { randomBytes } from "node:crypto";

import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { AsyncBuffer } from "hyparquet";
import { parquetMetadataAsync, parquetReadObjects } from "hyparquet";

import { LakeTableError } from "../../cloud/lake/iceberg.ts";
import { drain, eventColumns, lakeOf } from "../testing/fold-lake.ts";
import { pagedParquet } from "../testing/paged-parquet.ts";
import type { PageLocation } from "../testing/paged-parquet.ts";
import { rowReader } from "./basin-rows.ts";

const MIB = 1024 * 1024;

const noise = (bytes: number) => randomBytes(bytes / 2).toString("hex");

type Damage = Omit<
  Parameters<typeof pagedParquet>[2],
  "pageRows" | "keyedRows"
>;

const largeEvents = (
  sizes: readonly number[],
  keyedRows: number,
  damage: Damage = {},
) => {
  const properties = sizes.map((size, index) =>
    JSON.stringify({ value: index, pad: noise(size) }),
  );
  const chains = sizes.map((size, index) =>
    index % 3 === 0 ? noise(size / 4) : null,
  );
  const { properties: _small, ...columns } = eventColumns(0);
  const named = Object.entries(columns).map(([name, column]) => ({
    name,
    data: sizes.map((_size, index) => column(index)),
    nullable: false,
  }));
  const file = pagedParquet(
    sizes.length,
    [
      ...named,
      { name: "properties", data: properties, nullable: false },
      { name: "elements_chain", data: chains, nullable: true },
    ],
    { pageRows: 150, keyedRows, ...damage },
  );
  return { file, properties, chains };
};

const tracked = (source: AsyncBuffer) => {
  const reads: number[] = [];
  const file: AsyncBuffer = {
    byteLength: source.byteLength,
    slice: (start, end = source.byteLength) => {
      reads.push(end - start);
      return source.slice(start, end);
    },
  };
  return { file, reads };
};

const sizesOf = (count: number, size: (index: number) => number) =>
  Array.from({ length: count }, (_value, index) => size(index));

const even = sizesOf(450, () => 64 * 1024);
const tapered = sizesOf(450, (index) => (index < 300 ? 64 * 1024 : 64));
const mixed = sizesOf(400, (index) =>
  index >= 200 && index < 230 ? 900 * 1024 : 64,
);

const readAll = (data: ArrayBuffer, rows: number, from = 0) =>
  Effect.gen(function* () {
    const footer = yield* Effect.promise(() => parquetMetadataAsync(data));
    const rowsAt = rowReader({ file: data, footer }, parquetReadObjects);
    const found: Record<string, unknown>[] = [];
    while (from + found.length < rows) {
      const start = from + found.length;
      const end = Math.min(rows, start + 100);
      for (const row of yield* rowsAt(start, end)) {
        found.push(row);
      }
    }
    return found;
  });

const changed =
  (
    column: string,
    change: (pages: readonly PageLocation[]) => PageLocation[],
  ) =>
  (name: string, pages: readonly PageLocation[]) =>
    name === column ? change(pages) : pages;

const longer = (pages: readonly PageLocation[]) =>
  pages.map((page) => ({
    ...page,
    compressed_page_size: page.compressed_page_size + 1,
  }));

describe("large event files", () => {
  it.effect.each([
    { name: "one large row group", sizes: even, keyedRows: 150 },
    { name: "the largest events among small ones", sizes: mixed, keyedRows: 0 },
    { name: "a large dictionary", sizes: mixed, keyedRows: 400 },
  ])(
    "folds every event of $name in small reads",
    ({ sizes, keyedRows }) =>
      Effect.gen(function* test() {
        const { file, properties } = largeEvents(sizes, keyedRows);
        expect(file.data.byteLength).toBeGreaterThan(8 * MIB);
        const lake = yield* lakeOf([[file]]);
        const source = tracked(file.data);
        const reader: typeof lake.table.resolver.reader = (path, bytes) =>
          path.includes("part-")
            ? source.file
            : lake.table.resolver.reader(path, bytes);
        const { log } = yield* drain(
          { ...lake, table: { resolver: { reader } } },
          { bufferBytes: 0 },
        );
        const rows = log.flatMap(({ page }) => page.rows);
        expect(rows.map((row) => row.properties)).toEqual(properties);
        expect(rows.map((row) => row.request_index)).toEqual([...sizes.keys()]);
        expect(Math.max(...source.reads)).toBeLessThanOrEqual(2 * MIB);
      }),
    30_000,
  );

  it.effect("keeps the nulls of a large optional column in place", () =>
    Effect.gen(function* test() {
      const { file, chains } = largeEvents(even, 150);
      const found = yield* readAll(file.data, file.rows);
      expect(found.map((row) => row["elements_chain"])).toEqual(chains);
    }),
  );

  it.effect.each([
    {
      name: "lists too few pages of a small column",
      index: changed("project_id", (pages) => pages.slice(0, 1)),
    },
    {
      name: "lists too few pages of the properties",
      index: changed("properties", (pages) => pages.slice(0, 2)),
    },
    {
      name: "points to the wrong page",
      index: changed("properties", (pages) =>
        pages.map((page, at) => ({
          ...(at === 2 ? (pages[1] ?? page) : page),
          first_row_index: page.first_row_index,
        })),
      ),
    },
  ])("reads the right events when the page index $name", ({ index }) =>
    Effect.gen(function* test() {
      const { file, properties } = largeEvents(even, 0, { index });
      const found = yield* readAll(file.data, file.rows);
      expect(found.map((row) => row["properties"])).toEqual(properties);
      expect(found.map((row) => row["project_id"])).toEqual(even.map(() => 1n));
      expect(found.map((row) => row["request_index"])).toEqual(
        even.map((_size, at) => BigInt(at)),
      );
    }),
  );

  it.effect.each([
    {
      name: "a page starts at the wrong event",
      until: 250,
      damage: {
        index: changed("properties", (pages) =>
          pages.map((page, at) => ({
            ...page,
            first_row_index: page.first_row_index - (at === 1 ? 1n : 0n),
          })),
        ),
      },
    },
    {
      name: "a page is too long and lacks an event",
      until: 450,
      damage: {
        index: changed("properties", longer),
        shortColumn: "properties",
      },
    },
    {
      name: "a page lacks an event",
      until: 450,
      damage: { shortColumn: "properties" },
    },
  ])("fails when $name", ({ damage, until }) =>
    Effect.gen(function* test() {
      const { file } = largeEvents(tapered, 0, damage);
      const error = yield* Effect.flip(readAll(file.data, until, 200));
      expect(error).toBeInstanceOf(LakeTableError);
    }),
  );
});
