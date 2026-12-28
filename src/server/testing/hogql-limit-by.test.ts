import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { record } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const ROWS = [
  { team: "a", size: 3 },
  { team: "a", size: 1 },
  { team: "a", size: 2 },
  { team: "b", size: 5 },
  { team: "b", size: 4 },
  { team: "c" },
  { team: "c", size: 7 },
  { size: 8 },
  { size: 9 },
].map((props, index) => record(index + 1, props));

const SOURCE =
  "(SELECT properties.team AS g, toInt(properties.size) AS n FROM events)";

describe("LIMIT … BY gives ClickHouse 26.9's rows", () => {
  it.effect.each([
    [
      `SELECT g, n FROM ${SOURCE} ORDER BY n DESC LIMIT 1 BY g`,
      [
        [null, 9],
        ["c", 7],
        ["b", 5],
        ["a", 3],
      ],
    ],
    [
      `SELECT * FROM ${SOURCE} ORDER BY n LIMIT 2 BY g LIMIT 4`,
      [
        ["a", 1],
        ["a", 2],
        ["b", 4],
        ["b", 5],
      ],
    ],
    [
      `SELECT g, n FROM ${SOURCE} ORDER BY n LIMIT 1 OFFSET 1 BY g`,
      [
        ["a", 2],
        ["b", 5],
        [null, 9],
        ["c", null],
      ],
    ],
    [
      `SELECT g, n FROM ${SOURCE} ORDER BY g, n LIMIT 1 BY g LIMIT 2 OFFSET 1`,
      [
        ["b", 4],
        ["c", 7],
      ],
    ],
    [
      `SELECT n FROM ${SOURCE} ORDER BY n LIMIT 1 BY g, n > 4`,
      [[1], [4], [5], [7], [8], [null]],
    ],
    [
      `SELECT g AS team, sum(n) AS total FROM ${SOURCE} GROUP BY g, n > 2 ORDER BY total DESC LIMIT 1 BY team`,
      [
        [null, 17],
        ["b", 9],
        ["c", 7],
        ["a", 3],
      ],
    ],
    [
      `SELECT count(), sum(n) FROM (SELECT g, n FROM ${SOURCE} ORDER BY n DESC LIMIT 1 BY g)`,
      [[4, 24]],
    ],
    [
      `WITH firsts AS (SELECT g, n FROM ${SOURCE} ORDER BY n LIMIT 1 BY g) SELECT n FROM firsts WHERE n > 1 ORDER BY n LIMIT 1 BY n`,
      [[4], [7], [8]],
    ],
  ] as const)("%s", ([query, expected]) =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(query, ROWS);
      expect(rows).toEqual(expected);
    }),
  );
});
