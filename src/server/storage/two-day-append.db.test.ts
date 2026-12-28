import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { FoldStatus } from "../../fold/fold.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { onEachDatabase } from "../testing/databases.ts";
import { eventColumns, lakeOf, parquetFile } from "../testing/fold-lake.ts";
import type { FoldFile } from "../testing/fold-lake.ts";
import { stored } from "../testing/fold-records.ts";
import { addProject } from "../testing/projects.ts";
import { consumePages } from "./basin-consumer-source.ts";
import { commitPage } from "./page-attempt.ts";

const DAY_MS = 86_400_000;

const file = (tag: number, times: readonly string[]): FoldFile => {
  const at = (index: number) => new Date(times[index] ?? 0);
  return {
    ...parquetFile(times.length, {
      ...eventColumns(tag),
      distinct_id: () => "ann",
      event: () => "$set",
      timestamp: at,
      received_at: at,
      properties: (index) =>
        JSON.stringify({ $set: { plan: `${tag}-${index}` } }),
    }),
    day: Math.floor(at(0).getTime() / DAY_MS),
  };
};

const earlier = file(1, ["2026-12-20T23:59:30Z", "2026-12-20T23:59:40Z"]);
const later = file(2, ["2026-12-21T00:00:10Z", "2026-12-21T00:00:20Z"]);

onEachDatabase("An append that holds two days", (it) => {
  it.effect("folds the earlier day first, one row at a time", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      const { table, metadata } = yield* lakeOf([[later, earlier]]);
      const { positions } = yield* FoldStatus;
      const plans: unknown[] = [];
      for (let row = 0; row < 4; row += 1) {
        yield* consumePages(
          table,
          metadata,
          (yield* positions).cursor,
          { limit: 1, budget: 1 },
          commitPage,
        );
        const [ann] = yield* stored(
          "select properties ->> 'plan' as plan, created_at from persons",
        );
        plans.push(ann);
      }
      const created_at = "2026-12-20T23:59:30.000Z";
      expect(plans).toMatchObject([
        { plan: "1-0", created_at },
        { plan: "1-1", created_at },
        { plan: "2-0", created_at },
        { plan: "2-1", created_at },
      ]);
    }).pipe(Effect.provide(WebCryptoLayer)),
  );
});
