import { expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { eventColumns, foldLake, parquetFile } from "../testing/fold-lake.ts";
import { consumePages } from "./basin-consumer-source.ts";

it.effect("saves no empty page when a page ends with its file", () =>
  Effect.gen(function* test() {
    const { metadata, table } = yield* Effect.promise(() =>
      foldLake([1, 2].map((tag) => [parquetFile(3, eventColumns(tag))])),
    );
    const sizes: number[] = [];
    yield* consumePages(
      table,
      metadata,
      null,
      { limit: 3, budget: 10 },
      (_expected, page) => {
        sizes.push(page.rows.length);
        return Effect.succeed(true);
      },
    );
    expect(sizes).toEqual([3, 3]);
  }),
);
