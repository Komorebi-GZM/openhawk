import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";

import { loadParser } from "../src/cloud/sql/check-query.ts";
import { eventQueryContract } from "../src/server/storage/event-query.contract.ts";
import { STAND_IN_PROJECT } from "../src/server/testing/query-stand-in.ts";
import {
  duckDbLake,
  NAMESPACE,
  openDuckDb,
  runOnDuckDb,
} from "./iceberg-lake/duckdb-lake.ts";

const event = (properties: string) => ({
  project_id: STAND_IN_PROJECT,
  uuid: "0193f6d2-7c1e-7000-8000-000000000001",
  event: "click",
  distinct_id: "one",
  properties,
  timestamp: "2025-01-01T00:00:00.123456Z",
  received_at: "2025-01-01T00:00:00.123456Z",
  kind: "event" as const,
  session_id: null,
  request_index: 0,
});

const run = runOnDuckDb(STAND_IN_PROJECT);
const queryRows = async (...args: Parameters<typeof run>) =>
  (await Effect.runPromise(run(...args))).rows;

if (Option.isSome(duckDbLake)) {
  const catalog = `http://${duckDbLake.value}:8181/catalog/v1`;
  beforeAll(async () => {
    await Effect.runPromise(loadParser());
    const config = await fetch(`${catalog}/config?warehouse=lake`);
    const { defaults } = Schema.decodeUnknownSync(
      Schema.Struct({ defaults: Schema.Struct({ prefix: Schema.String }) }),
    )(await config.json());
    const url = `${catalog}/${defaults.prefix}/namespaces/${NAMESPACE}`;
    await queryRows("select 1", []);
    expect((await fetch(url)).status).toBe(200);
    return async () => {
      expect((await fetch(url)).status).toBe(404);
    };
  });
}

describe.runIf(Option.isSome(duckDbLake))("DuckDB on Iceberg", () => {
  eventQueryContract(openDuckDb(STAND_IN_PROJECT));

  it("compares instants across offsets without changing ordinary strings", async () => {
    const rows = await queryRows(
      `select now() = '2025-01-01T01:30:00.123456+01:30',
                '2024-12-31T17:00:00.123456-07:00' = now(),
                '2025-01-01T01:30:00.123456+01:30'`,
      [],
      { env: { now: "2025-01-01T00:00:00.123456Z" } },
    );
    expect(rows).toEqual([[true, true, "2025-01-01T01:30:00.123456+01:30"]]);
  });

  it.each(["+24:00", "-05:60"])(
    "refuses the invalid offset %s",
    async (zone) => {
      await expect(
        queryRows(
          `select timestamp < '2025-01-01T00:00:00${zone}' from events`,
          [event("{}")],
        ),
      ).rejects.toMatchObject({ status: 400 });
    },
  );

  it("compares nanoseconds on both sides of a stored microsecond", async () => {
    const rows = await queryRows(
      `select timestamp < '2025-01-01T00:00:00.123456001Z',
                timestamp in ('2025-01-01T00:00:00.1234561Z'),
                timestamp between '2024-12-31T23:00:00.123455999-01' and '2025-01-01T05:30:00.123456001+05:30',
                timestamp = '2024-12-31T22:00:00.123456-02' from events`,
      [event("{}")],
    );
    expect(rows).toEqual([[true, false, true, true]]);
  });

  it("returns the exact UTC instant for a nanosecond clock reading", async () => {
    const rows = await queryRows("select now()", [], {
      env: { now: "1970-01-01T00:59:59.999999999+01:00" },
    });
    expect(rows).toEqual([["1969-12-31T23:59:59.999999999Z"]]);
  });

  it.each(["1", "-1"])(
    "refuses integer literal %s modulo zero",
    async (value) => {
      await expect(queryRows(`select ${value} % 0`, [])).rejects.toMatchObject({
        status: 400,
        code: "division_by_zero",
      });
    },
  );

  it.each(["/", "%"])("returns NULL for a zero divisor with %s", async (op) => {
    const rows = await queryRows(
      `select 5 ${op} (length(event) - 5), 0 ${op} 0.0, 5 ${op} 2 from events`,
      [event("{}")],
    );
    expect(rows).toEqual([[null, null, op === "/" ? 2.5 : 1]]);
  });

  it("uses the JSONExtract defaults for invalid documents", async () => {
    const rows = await queryRows(
      `select JSONExtractString('{', 'x'), JSONExtractInt('{', 'x'),
        JSONExtractFloat('{', 'x'), JSONExtractBool('{', 'x')`,
      [],
    );
    expect(rows).toEqual([["", 0, 0, false]]);
  });

  it("expands no elements from invalid JSON", async () => {
    const rows = await queryRows(
      "select arrayJoin(JSONExtractArrayRaw(properties.items)) from events",
      [event('{"items":"["}')],
    );
    expect(rows).toEqual([]);
  });

  it("returns NULL for a property in invalid JSON", async () => {
    const rows = await queryRows("select properties.x from events", [
      event("{"),
    ]);
    expect(rows).toEqual([[null]]);
  });

  it("keeps JSON strings, numbers and null elements distinct", async () => {
    const rows = await queryRows(
      "select arrayJoin(JSONExtractArrayRaw(properties, 'items')) as item from events order by item",
      [event('{"items":["1e+21",1.5,null]}')],
    );
    expect(rows).toEqual([['"1e+21"'], ["1.5"], ["null"]]);
  });

  it("allows punctuation outside a regex character class", async () => {
    const rows = await queryRows("select match('a--b', 'a--b')", []);
    expect(rows).toEqual([[true]]);
  });

  it("keeps case-insensitive literal matching and expands sharp s", async () => {
    const rows = await queryRows(
      "select upper('ß'), upper(properties.word), event =~* '^C[li]+' from events",
      [event('{"word":"Straße"}')],
    );
    expect(rows).toEqual([["SS", "STRASSE", true]]);
  });

  it("orders argMin and argMax with constant keys and values", async () => {
    const rows = await queryRows(
      "select argMin('first', timestamp), argMax(event, 'same') from events",
      [
        event("{}"),
        {
          ...event("{}"),
          event: "another",
          uuid: "0193f6d2-7c1e-7000-8000-000000000002",
        },
      ],
    );
    expect(rows).toEqual([["first", "another"]]);
  });
});
