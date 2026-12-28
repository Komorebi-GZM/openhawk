import { PgClient } from "@effect/sql-pg";
import { expect, it as test } from "@effect/vitest";
import { Effect } from "effect";

import { adminLayer } from "../server/testing/admin-database.ts";
import { onEachDatabase, portableSql } from "../server/testing/databases.ts";
import { at, event, later, resetFold } from "../server/testing/fold-pages.ts";
import { foldRows, stored } from "../server/testing/fold-records.ts";
import { addProject } from "../server/testing/projects.ts";
import { MOST_PROPERTY_TYPES } from "./notes.ts";
import { PropertyTypes } from "./property-types.ts";

const typesOf = stored(
  "select project_id, name, type from property_types order by project_id, name",
);
const middle = "2026-12-07T12:02:00.000Z";
const arrivals = stored(
  "select name, type, first_received_at from property_types order by name",
);
const sent = (index: number, properties: object, project = 1) => ({
  ...event(index, "buy", "ann", properties),
  project_id: project,
});

const numbers = (count: number) =>
  `(with recursive n(i) as (select 1 union all select i + 1 from n where i < ${count}) select i from n)`;

onEachDatabase("property types", (it) => {
  it.effect("keeps the first type that each project sends", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* addProject("phc_b");
      yield* foldRows(null, 1, [
        sent(1, { price: 9, plan: "pro", day: "12/15/2026", empty: null }),
        sent(2, { price: "9" }, 2),
      ]);
      yield* foldRows(1, 2, [
        sent(3, { price: "9", plan: 1, day: 5, empty: true }),
        sent(4, { price: 9 }, 2),
      ]);
      expect(yield* typesOf).toEqual([
        { project_id: 1, name: "day", type: "DateTime" },
        { project_id: 1, name: "empty", type: "Boolean" },
        { project_id: 1, name: "plan", type: "String" },
        { project_id: 1, name: "price", type: "Numeric" },
        { project_id: 2, name: "price", type: "String" },
      ]);
      const types = yield* PropertyTypes;
      expect(yield* types.of(1, ["price", "Price", "it's", "missing"])).toEqual(
        new Map([["price", "Numeric"]]),
      );
      expect(yield* types.of(1, [])).toEqual(new Map());
    }),
  );

  it.effect("keeps when the event arrived that gave a property its type", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      const rows = [
        { ...sent(1, { price: "9", size: 1 }), received_at: later },
        { ...sent(2, { price: 9, size: null }), received_at: middle },
        { ...sent(3, { price: null }), received_at: at },
      ];
      const expected = [
        { name: "price", type: "String", first_received_at: later },
        { name: "size", type: "Numeric", first_received_at: later },
      ];
      yield* foldRows(null, 1, rows);
      expect(yield* arrivals).toEqual(expected);
      expect(yield* foldRows(null, 1, rows)).toEqual({ _tag: "CursorMoved" });
      yield* foldRows(1, 2, rows);
      yield* foldRows(2, 3, [
        { ...sent(4, { price: "9", size: "x" }), received_at: at },
      ]);
      expect(yield* arrivals).toEqual(expected);
    }),
  );

  it.effect("ends with the winning page's type when two pages race", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      const race = Effect.all(
        [
          foldRows(null, 1, [sent(1, { price: 9 })]),
          foldRows(null, 1, [sent(2, { price: "9" })]),
        ],
        { concurrency: 2 },
      );
      const outcomes = (yield* race).map(({ _tag }) => _tag);
      expect(outcomes.toSorted()).toEqual(["Applied", "CursorMoved"]);
      const type = outcomes[0] === "Applied" ? "Numeric" : "String";
      const expected = [{ project_id: 1, name: "price", type }];
      expect(yield* typesOf).toEqual(expected);
      yield* race;
      expect(yield* typesOf).toEqual(expected);
    }),
  );

  it.effect("adds none to a project that is being deleted", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* addProject("phc_b");
      yield* portableSql(
        `update projects set deleting_at = '${later}' where id = 1`,
      );
      yield* foldRows(null, 1, [
        sent(1, { price: 9 }),
        sent(2, { price: 9 }, 2),
      ]);
      expect(yield* typesOf).toEqual([
        { project_id: 2, name: "price", type: "Numeric" },
      ]);
    }),
  );

  it.effect("keeps types from the good projects of a page with a bad row", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* foldRows(
        null,
        1,
        [sent(1, { price: 9 }), sent(2, { price: 9 }, 7)],
        "failing",
      );
      expect(yield* typesOf).toEqual([
        { project_id: 1, name: "price", type: "Numeric" },
      ]);
    }),
  );

  it.effect("stops at a project's limit and leaves other projects room", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* addProject("phc_b");
      yield* portableSql(
        `insert into property_types (project_id, name, type, first_received_at)
          select 1, 'n' || i, 'String', '${at}' from ${numbers(MOST_PROPERTY_TYPES - 1)} n`,
      );
      const names = "select project_id, name, type from property_types";
      const added = stored(
        `${names} where name in ('new1', 'new2', 'new3') order by project_id, name`,
      );
      yield* foldRows(null, 1, [
        sent(1, { n1: 5, new2: 1, new1: 1 }),
        sent(2, { new1: 1, new2: 1 }, 2),
      ]);
      const full = yield* added;
      expect(full).toEqual([
        { project_id: 1, name: "new2", type: "Numeric" },
        { project_id: 2, name: "new1", type: "Numeric" },
        { project_id: 2, name: "new2", type: "Numeric" },
      ]);
      yield* foldRows(1, 2, [sent(3, { new3: 1 }), sent(4, { new3: 1 }, 2)]);
      expect(yield* added).toEqual([
        ...full,
        { project_id: 2, name: "new3", type: "Numeric" },
      ]);
      expect(yield* stored(`${names} where name = 'n1'`)).toEqual([
        { project_id: 1, name: "n1", type: "String" },
      ]);
    }),
  );
});

const LISTED = 50_000;
const SENT = 10_000;
const ASKED = 2000;
const TIME_LIMIT_MS = 3000;

test.effect(
  "looks each name up on its own while Postgres takes the list for empty",
  () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient;
      yield* resetFold(sql);
      const project = JSON.stringify({
        id: 1,
        property_types: [
          ...Array.from({ length: SENT }, (_value, index) => `n${index + 1}`),
          "new",
        ].map((name) => [name, "Numeric", at]),
        most_property_types: MOST_PROPERTY_TYPES,
      });
      const types = yield* PropertyTypes;
      const asked = Array.from(
        { length: ASKED },
        (_value, index) => `n${LISTED - index}`,
      );
      const found = yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`insert into property_types (project_id, name, type, first_received_at)
            select 1, 'n' || n, 'String', ${at}::timestamptz
            from generate_series(1, ${LISTED}::integer) n`;
          yield* sql`analyze property_types`;
          yield* sql`update pg_class set reltuples = 0
            where relname in ('property_types', 'property_types_pkey')`;
          yield* sql`select set_config('statement_timeout', ${String(TIME_LIMIT_MS)}, true)`;
          yield* sql`select openhawk_note_property_types(${project}::jsonb)`;
          return yield* types.of(1, [...asked, "missing"]);
        }),
      );
      expect(found).toEqual(new Map(asked.map((name) => [name, "String"])));
      expect(
        yield* sql`select name, type from property_types where type <> 'String'`,
      ).toEqual([{ name: "new", type: "Numeric" }]);
      expect(
        yield* sql`select count(*)::integer as listed from property_types`,
      ).toEqual([{ listed: LISTED + 1 }]);
    }).pipe(Effect.provide(adminLayer)),
  30_000,
);
