import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { CASES, matches, seedRecords } from "./posthog-corpus.ts";
import { runOnStandIn, STAND_IN_PROJECT } from "./query-stand-in.ts";

beforeAll(() => loadParser());

describe("PostHog's HogQL test queries", () => {
  it.effect.each(CASES.map((item) => [item.id, item] as const))(
    "%s returns PostHog's rows",
    ([, item]) =>
      Effect.gen(function* test() {
        const records = seedRecords(item.seed, (project) =>
          project === 1 ? STAND_IN_PROJECT : STAND_IN_PROJECT + project,
        );
        const { rows } = yield* runOnStandIn(item.query, records, {
          env: { now: item.now.replace("Z", ".000000Z") },
        });
        expect(matches(item, rows) ? item.rows : rows).toEqual(item.rows);
      }),
  );
});
