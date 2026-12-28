import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { ENV } from "../hawkql/compile/testing.ts";
import { bookshopEvents } from "../hawkql/testing/bookshop-events.ts";
import {
  expectedRows,
  UNORDERED,
} from "../hawkql/testing/bookshop-expected.ts";
import {
  bookshopQueries,
  queryLabel,
} from "../hawkql/testing/bookshop-queries.ts";
import { record } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const NOW = Date.parse(ENV.now);
const EVENTS = bookshopEvents(Date.parse("2026-12-15T00:00:00Z"));
const RECORDS = EVENTS.map(({ properties, ...event }, index) =>
  record(index, properties, { ...event, received_at: event.timestamp }),
);

const rounded = (rows: readonly (readonly unknown[])[]) =>
  rows.map((row) =>
    row.map((cell) =>
      typeof cell === "number" ? Math.round(cell * 1e9) / 1e9 : cell,
    ),
  );
const sorted = (rows: readonly (readonly unknown[])[]) =>
  rows.toSorted((left, right) =>
    JSON.stringify(left).localeCompare(JSON.stringify(right)),
  );

describe("a bookshop's queries over its events", () => {
  it.effect.each(
    bookshopQueries().map((item) => [queryLabel(item), item] as const),
  )("%s returns ClickHouse's rows", ([, item]) =>
    Effect.gen(function* test() {
      const expected = rounded(expectedRows(item, EVENTS, NOW));
      const rows = rounded((yield* runOnStandIn(item.query, RECORDS)).rows);
      if (UNORDERED.has(item.name)) {
        expect(sorted(rows)).toEqual(sorted(expected));
      } else {
        expect(rows).toEqual(expected);
      }
    }),
  );
});
