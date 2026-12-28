import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { parquetReadObjects } from "hyparquet";

import {
  caughtUp,
  eventColumns,
  lakeOf,
  freshState,
  parquetFile,
  sequential,
  tick,
} from "../testing/fold-lake.ts";
import { windowRows } from "./basin-text-page.ts";

const footer = (rows: number, bytes: number) => ({
  num_rows: BigInt(rows),
  row_groups: [{ total_byte_size: BigInt(bytes) }],
});

describe("windowRows", () => {
  it("sizes the fetch window from footer bytes per row, within 1..512", () => {
    expect(windowRows(footer(1000, 1000 * 100))).toBe(512);
    expect(windowRows(footer(1000, 1000 * 64 * 1024))).toBe(128);
    expect(windowRows(footer(10, 10 * 32 * 1024 * 1024))).toBe(1);
    expect(windowRows(footer(0, 0))).toBe(512);
  });

  it.effect(
    "reads wide rows in smaller windows and still folds every row",
    () =>
      Effect.gen(function* test() {
        const pad = "x".repeat(64 * 1024);
        const lake = yield* lakeOf([
          [
            parquetFile(300, {
              ...eventColumns(0),
              properties: (index) => JSON.stringify({ value: index, pad }),
            }),
          ],
        ]);
        const state = freshState();
        const windows: number[] = [];
        yield* sequential(50, () =>
          Effect.map(
            tick(lake, state, {
              readRows: (options) => {
                windows.push((options.rowEnd ?? 0) - (options.rowStart ?? 0));
                return parquetReadObjects(options);
              },
            }),
            caughtUp,
          ),
        );
        expect(Math.max(...windows)).toBeLessThanOrEqual(128);
        expect(windows.reduce((sum, rows) => sum + rows, 0)).toBe(300);
        expect(state.cursor).toMatchObject({ child: null, offset: 0 });
      }),
  );
});
