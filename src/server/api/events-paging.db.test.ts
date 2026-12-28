import { randomBytes } from "node:crypto";

import { PgClient } from "@effect/sql-pg";
import { beforeEach, describe, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { archiveCall, archiveRow, stored } from "../testing/archive-events.ts";
import { hashedKey } from "../testing/keys.ts";
import { resetSentRows, sentRows } from "../testing/projected-stream.ts";

const KEY = "phx_events_paging_key";
const EVER = "1970-01-01T00:00:00Z";
const PAGE_BYTES = 16 * 1024 * 1024;

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const Listing = Schema.Struct({
  next: Schema.NullOr(Schema.String),
  results: Schema.Array(
    Schema.Struct({ id: Schema.String, event: Schema.String }),
  ),
});
const decodeListing = Schema.decodeUnknownSync(Listing);

const list = (search: string) =>
  Effect.map(
    archiveCall(
      `/api/projects/1/events/${search}`,
      { headers: { authorization: `Bearer ${KEY}` } },
      { database: adminLayer },
    ),
    ({ status, body }) => {
      expect(status, search).toBe(200);
      return decodeListing(body);
    },
  );

const walk = (search: string) =>
  Effect.gen(function* pages() {
    const seen: (typeof Listing.Type)["results"][] = [];
    let next: string | null = search;
    while (next !== null) {
      const page: typeof Listing.Type = yield* list(next);
      seen.push(page.results);
      next = page.next === null ? null : new URL(page.next).search;
    }
    return seen;
  });

const keyOf = (each: { id: string; event: string }) =>
  `${each.id} ${each.event}`;

const baseTime = "2026-12-01T10:00:00.000Z";
const insertEvents = (
  count: number,
  properties: (index: number) => string,
  tie: number,
) =>
  Effect.sync(() => {
    for (let index = 1; index <= count; index += 1) {
      const time = new Date(
        Date.parse(baseTime) - Math.floor(index / tie) * 1000,
      ).toISOString();
      sentRows.push(archiveRow(index, "$exception", time, properties(index)));
    }
  });

beforeEach(() =>
  Effect.gen(function* reset() {
    resetSentRows();
    yield* query(
      "truncate basin_erasure, basin_retention, error_issues, person_distinct_ids, persons, api_keys, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name) values ('phc_events', 'one')",
    );
    yield* query(
      "insert into error_issues (project_id,fingerprint,first_seen,last_seen) values (1,'paging',now(),now())",
    );
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash, scopes)
        values ('fixture-owner', ARRAY[1], 'one', '${yield* hashedKey(KEY)}', '{query:read,person:read}')`,
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })((it) => {
  describe("GET /api/projects/{id}/events/ paging", () => {
    it.effect(
      "ends a page of large events under the size budget, and the next link goes on with no gap or repeat",
      () =>
        Effect.gen(function* test() {
          yield* insertEvents(
            20,
            () =>
              JSON.stringify({ stack: randomBytes(524_288).toString("hex") }),
            4,
          );
          const pages = yield* walk(`?after=${EVER}`);
          const [first] = pages;
          expect(first?.length).toBeGreaterThan(1);
          expect(first?.length).toBeLessThan(20);
          const firstIds = new Set(first?.map((each) => each.id));
          const size = sentRows
            .filter((row) => firstIds.has(row.uuid))
            .reduce(
              (total, row) => total + Buffer.byteLength(row.properties),
              0,
            );
          expect(size).toBeLessThanOrEqual(PAGE_BYTES);
          expect(pages.flat().map((each) => keyOf(each))).toEqual(
            yield* stored,
          );
        }),
      60_000,
    );

    it.effect(
      "counts expanded properties and person fields toward the budget",
      () =>
        Effect.gen(function* test() {
          yield* insertEvents(
            8,
            () => JSON.stringify({ stack: "at frame ".repeat(300_000) }),
            1,
          );
          yield* query(
            `insert into persons (id, project_id, root_distinct_id, root_generation, properties) values
              ('00000000-0000-4000-8000-0000000000b1', 1, 'ana', 0,
                jsonb_build_object('name', repeat('ana ', 400000)))`,
          );
          yield* query(
            `insert into person_distinct_ids (project_id, distinct_id, person_id)
              values (1, 'ana', '00000000-0000-4000-8000-0000000000b1')`,
          );
          const pages = yield* walk(`?after=${EVER}&include_person=true`);
          expect(pages.map((page) => page.length)).toEqual([3, 3, 2]);
          expect(pages.flat().map((each) => keyOf(each))).toEqual(
            yield* stored,
          );
        }),
      60_000,
    );

    it.effect(
      "leaves out a person whose properties grow past 4 MiB as JSON, and the next link goes on after it",
      () =>
        Effect.gen(function* test() {
          yield* insertEvents(2, () => "{}", 1);
          yield* query(
            `insert into persons (id, project_id, root_distinct_id, root_generation, properties) values
              ('00000000-0000-4000-8000-0000000000b1', 1, 'ana', 0,
                jsonb_build_object('name', repeat(chr(1), 1000000)))`,
          );
          yield* query(
            `insert into person_distinct_ids (project_id, distinct_id, person_id)
              values (1, 'ana', '00000000-0000-4000-8000-0000000000b1')`,
          );
          const { status, body } = yield* archiveCall(
            `/api/projects/1/events/?after=${EVER}&limit=1&include_person=true`,
            { headers: { authorization: `Bearer ${KEY}` } },
            { database: adminLayer },
          );
          expect(status).toBe(200);
          const text = JSON.stringify(body);
          expect(text.length).toBeLessThan(PAGE_BYTES);
          expect(text.match(/"\$openhawk_omitted_bytes":\d{7}/gu)).toHaveLength(
            1,
          );
          const pages = yield* walk(
            `?after=${EVER}&limit=1&include_person=true`,
          );
          expect(pages.flat().map((each) => keyOf(each))).toEqual(
            yield* stored,
          );
        }),
      60_000,
    );

    it.effect("keeps the next link short for a long event name", () =>
      Effect.gen(function* test() {
        for (let index = 1; index <= 3; index += 1) {
          sentRows.push(
            archiveRow(
              index,
              "e".repeat(32_768) + String(index),
              baseTime,
              "{}",
            ),
          );
        }
        const first = yield* list(`?after=${EVER}&limit=1`);
        expect(first.next?.length).toBeLessThan(1024);
        const pages = yield* walk(`?after=${EVER}&limit=1`);
        expect(pages.flat().map((each) => keyOf(each))).toEqual(yield* stored);
      }),
    );

    it.effect(
      "counts event names toward the budget",
      () =>
        Effect.gen(function* test() {
          for (let index = 1; index <= 120; index += 1) {
            sentRows.push(
              archiveRow(
                index,
                "e".repeat(150 * 1024) + String(index),
                new Date(Date.parse(baseTime) - index * 1000).toISOString(),
                "{}",
              ),
            );
          }
          const pages = yield* walk(`?after=${EVER}&limit=1000`);
          expect(pages[0]?.length).toBeGreaterThan(1);
          expect(pages[0]?.length).toBeLessThan(120);
          expect(pages.flat().map((each) => keyOf(each))).toEqual(
            yield* stored,
          );
        }),
      60_000,
    );

    it.effect(
      "returns events that share a time across pages exactly once",
      () =>
        Effect.gen(function* test() {
          yield* insertEvents(5, () => "{}", 100);
          sentRows.push(archiveRow(3, "$pageview", baseTime, "{}"));
          const pages = yield* walk(`?after=${EVER}&limit=2`);
          expect(pages.map((page) => page.length)).toEqual([2, 2, 2]);
          expect(pages.flat().map((each) => keyOf(each))).toEqual(
            yield* stored,
          );
        }),
    );
  });
});
