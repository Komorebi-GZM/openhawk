import { createHash, randomBytes } from "node:crypto";

import { PgClient } from "@effect/sql-pg";
import { beforeEach, describe, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { RESPONSE_BYTES } from "../hawkql/admission.ts";
import { jsonBytes } from "../lib/bytes.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { archiveCall, archiveRow, stored } from "../testing/archive-events.ts";
import { hashedKey } from "../testing/keys.ts";
import { resetSentRows, sentRows } from "../testing/projected-stream.ts";

const KEY = "phx_events_query_key";
const PERSON = "00000000-0000-4000-8000-0000000000b1";
const CURSOR = `2026-12-10T05:01:00Z|${PERSON}|${"a".repeat(32)}`;

const query = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(text));

const ask = (asked: Readonly<Record<string, unknown>>) =>
  Effect.map(
    archiveCall(
      "/api/projects/1/query/",
      {
        method: "POST",
        headers: { authorization: `Bearer ${KEY}` },
        body: JSON.stringify({
          query: {
            kind: "EventsQuery",
            select: ["uuid", "event", "timestamp"],
            ...asked,
          },
        }),
      },
      { database: adminLayer },
    ),
    ({ status, body }) => ({ status, body }),
  );

const Answer = Schema.Struct({
  results: Schema.Array(Schema.Array(Schema.NullOr(Schema.String))),
  nextCursor: Schema.NullOr(Schema.String),
});

const read = (asked: Readonly<Record<string, unknown>>) =>
  Effect.map(ask(asked), ({ status, body }) => {
    expect(status, JSON.stringify(body)).toBe(200);
    return Schema.decodeUnknownSync(Answer)(body);
  });

const walk = (asked: Readonly<Record<string, unknown>>) =>
  Effect.gen(function* pages() {
    const seen: (typeof Answer.Type)["results"][] = [];
    let before: string | null = "9999-12-31T23:59:59Z";
    while (before !== null) {
      const page: typeof Answer.Type = yield* read({ ...asked, before });
      seen.push(page.results);
      before = page.nextCursor;
    }
    return seen;
  });

const selecting = (times: number) => ({
  select: [
    "uuid",
    "event",
    "timestamp",
    ...Array.from({ length: times }, () => "properties.stack"),
  ],
});

const hoursAgo = (hours: number) =>
  new Date(Date.now() - hours * 3_600_000).toISOString();

const asking = (bytes: number) =>
  Effect.gen(function* () {
    sentRows.splice(
      0,
      sentRows.length,
      archiveRow(
        1,
        "$exception",
        hoursAgo(1),
        JSON.stringify({ stack: "x".repeat(bytes) }),
      ),
    );
    return yield* ask({
      select: Array.from({ length: 32 }, () => "properties.stack"),
    });
  });

const uuidOf = (index: number) =>
  `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;

const firstCells = (rows: (typeof Answer.Type)["results"]) =>
  rows.map(([first]) => first);

beforeEach(() =>
  Effect.gen(function* reset() {
    resetSentRows();
    yield* query(
      "truncate basin_erasure, basin_retention, error_issues, person_distinct_ids, persons, api_keys, projects restart identity cascade",
    );
    yield* query(
      `insert into projects (token, name, settings) values
        ('phc_events_query', 'one', '{"timezone": "America/New_York"}')`,
    );
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash, scopes)
        values ('fixture-owner', ARRAY[1], 'one', '${yield* hashedKey(KEY)}', '{query:read}')`,
    );
    yield* query(
      `insert into persons (id, project_id, root_distinct_id, root_generation, properties)
        values ('${PERSON}', 1, 'ana', 0, '{}')`,
    );
    yield* query(
      `insert into person_distinct_ids (project_id, distinct_id, person_id)
        values (1, 'ana', '${PERSON}'), (1, 'ana-phone', '${PERSON}')`,
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })((it) => {
  describe("EventsQuery", () => {
    it.effect("answers the last day in the shape PostHog uses", () =>
      Effect.gen(function* test() {
        sentRows.push(
          archiveRow(
            1,
            "$pageview",
            hoursAgo(1),
            JSON.stringify({ $current_url: "https://shop.test/", items: [2] }),
            { distinctId: "ana" },
          ),
          archiveRow(2, "$pageview", hoursAgo(30), "{}", { distinctId: "bob" }),
        );
        const select = [
          "distinct_id",
          "properties.$current_url",
          "properties.items",
          "properties.missing",
        ];
        expect(yield* ask({ select })).toMatchObject({
          status: 200,
          body: {
            columns: select,
            types: [
              "String",
              "Nullable(String)",
              "Nullable(String)",
              "Nullable(String)",
            ],
            results: [["ana", "https://shop.test/", "[2]", null]],
            hasMore: false,
            limit: 100,
            offset: 0,
            nextCursor: null,
          },
        });
        expect((yield* read({ after: "all" })).results).toHaveLength(2);
      }),
    );

    it.effect("finds a person's events by UUID and by number", () =>
      Effect.gen(function* test() {
        sentRows.push(
          archiveRow(1, "$pageview", hoursAgo(1), "{}", { distinctId: "ana" }),
          archiveRow(2, "$pageview", hoursAgo(2), "{}", { distinctId: "bob" }),
          archiveRow(3, "opened", hoursAgo(3), "{}", {
            distinctId: "ana-phone",
          }),
        );
        for (const personId of [PERSON, "1"]) {
          expect(firstCells((yield* read({ personId })).results)).toEqual([
            uuidOf(1),
            uuidOf(3),
          ]);
        }
        expect(
          (yield* read({ personId: PERSON, event: "opened" })).results,
        ).toEqual([[uuidOf(3), "opened", expect.any(String)]]);
      }),
    );

    it.effect("walks events that share a time with no gap or repeat", () =>
      Effect.gen(function* test() {
        const time = hoursAgo(1);
        for (let index = 1; index <= 7; index += 1) {
          sentRows.push(archiveRow(index, "$pageview", time, "{}"));
        }
        const pages = yield* walk({ limit: 3 });
        expect(pages.map((page) => page.length)).toEqual([3, 3, 1]);
        expect(
          pages.flat().map(([uuid, name]) => `${String(uuid)} ${String(name)}`),
        ).toEqual(yield* stored);
      }),
    );

    it.effect(
      "goes on from the cursor when large events end a page early",
      () =>
        Effect.gen(function* test() {
          for (let index = 1; index <= 20; index += 1) {
            const stack = randomBytes(524_288).toString("hex");
            sentRows.push(
              archiveRow(
                index,
                "$exception",
                hoursAgo(index / 10),
                JSON.stringify({ stack }),
              ),
            );
          }
          const pages = yield* walk({
            select: ["uuid", "event", "timestamp", "properties.stack"],
          });
          expect(pages.length).toBeGreaterThan(1);
          expect(
            pages
              .flat()
              .map(([uuid, name]) => `${String(uuid)} ${String(name)}`),
          ).toEqual(yield* stored);
        }),
      60_000,
    );

    it.effect("counts a property each time it is selected", () =>
      Effect.gen(function* test() {
        for (let index = 1; index <= 3; index += 1) {
          const stack = randomBytes(524_288).toString("hex");
          sentRows.push(
            archiveRow(
              index,
              "$exception",
              hoursAgo(index),
              JSON.stringify({ stack }),
            ),
          );
        }
        const pages = yield* walk(selecting(10));
        expect(pages.map((page) => page.length)).toEqual([1, 1, 1]);
        expect(
          pages.flat().map(([uuid, name]) => `${String(uuid)} ${String(name)}`),
        ).toEqual(yield* stored);
        expect(yield* ask(selecting(20))).toMatchObject({
          status: 422,
          body: {
            code: "result_too_large",
            detail:
              "The query result is larger than 16777216 bytes. Aggregate, select fewer columns, or add a LIMIT.",
          },
        });
      }),
    );

    it.effect("refuses more columns than an answer holds, without events", () =>
      Effect.gen(function* test() {
        const select = Array.from({ length: 400_000 }, () => "timestamp");
        expect(yield* ask({ select })).toMatchObject({
          status: 422,
          body: { code: "result_too_large" },
        });
      }),
    );

    it.effect("never answers more bytes than its limit", () =>
      Effect.gen(function* test() {
        const largest = RESPONSE_BYTES / 32 - 4;
        expect(yield* asking(largest)).toMatchObject({
          status: 422,
          body: { code: "result_too_large" },
        });
        const { status, body } = yield* asking(largest - 100);
        expect(status).toBe(200);
        const bytes = jsonBytes(body);
        expect(bytes).toBeLessThanOrEqual(RESPONSE_BYTES);
        expect(bytes).toBeGreaterThan(RESPONSE_BYTES - 4096);
      }),
    );

    it.effect.each([
      ["the page's limit", { limit: 1 }, 10],
      ["its bytes", selecting(10), 524_288],
    ] as const)(
      "walks events that share a time and UUID when %s ends each page",
      ([, asked, bytes]) =>
        Effect.gen(function* test() {
          const time = hoursAgo(1);
          const stack = randomBytes(bytes).toString("hex");
          for (const name of ["opened", "$pageview", "closed"]) {
            sentRows.push(archiveRow(1, name, time, JSON.stringify({ stack })));
          }
          const pages = yield* walk(asked);
          expect(pages.map((page) => page.length)).toEqual([1, 1, 1]);
          expect(
            pages
              .flat()
              .map(([uuid, name]) => `${String(uuid)} ${String(name)}`),
          ).toEqual(yield* stored);
        }),
    );

    it.effect("reads a time without an offset in the project's timezone", () =>
      Effect.gen(function* test() {
        sentRows.push(
          archiveRow(1, "early", "2026-12-10T04:59:00.000Z", "{}"),
          archiveRow(2, "late", "2026-12-10T05:01:00.000Z", "{}"),
        );
        const { results } = yield* read({
          after: "2026-12-10T00:00:00",
          before: "2026-12-10T00:02:00",
        });
        expect(firstCells(results)).toEqual([uuidOf(2)]);
      }),
    );

    it.effect("answers times and its cursor in the project's timezone", () =>
      Effect.gen(function* test() {
        sentRows.push(
          archiveRow(1, "winter", "2026-12-10T04:59:00.000Z", "{}"),
          archiveRow(2, "summer", "2026-07-10T04:59:00.120Z", "{}"),
          archiveRow(3, "older", "2026-07-01T00:00:00.000Z", "{}"),
        );
        const select = ["timestamp", "event"];
        const { body } = yield* ask({ after: "all", select, limit: 2 });
        const digest = createHash("md5").update("summer").digest("hex");
        const nextCursor = `2026-07-10T00:59:00.120000-04:00|${uuidOf(2)}|${digest}`;
        expect(body).toMatchObject({
          types: ["DateTime64(6, 'America/New_York')", "String"],
          results: [
            ["2026-12-09T23:59:00-05:00", "winter"],
            ["2026-07-10T00:59:00.120000-04:00", "summer"],
          ],
          nextCursor,
        });
        expect(
          (yield* read({ after: "all", select, before: nextCursor })).results,
        ).toEqual([["2026-06-30T20:00:00-04:00", "older"]]);
      }),
    );

    it.effect.each([
      ["with", `|${createHash("md5").update("tied").digest("hex")}`],
      ["without", ""],
    ] as const)(
      "reads a cursor %s a digest on either side, whole seconds included",
      ([, digest]) =>
        Effect.gen(function* test() {
          const time = "2026-12-10T05:01:00";
          for (let index = 1; index <= 3; index += 1) {
            sentRows.push(archiveRow(index, "tied", `${time}.000Z`, "{}"));
          }
          const cursor = `${time}+00:00|${uuidOf(2)}${digest}`;
          const older = yield* read({ after: "all", before: cursor });
          const newer = yield* read({ after: cursor });
          expect(firstCells(older.results)).toEqual([uuidOf(1)]);
          expect(firstCells(newer.results)).toEqual([uuidOf(3)]);
        }),
    );

    it.effect("pages without uuid past events that share a time", () =>
      Effect.gen(function* test() {
        const time = "2026-12-10T05:01:00.000Z";
        for (const [index, name] of ["one", "two", "three"].entries()) {
          sentRows.push(archiveRow(index + 1, name, time, "{}"));
        }
        const select = ["event", "timestamp"];
        const pages = yield* walk({ after: "all", select, limit: 1 });
        expect(firstCells(pages.flat())).toEqual(["three", "two", "one"]);
      }),
    );

    it.effect("reads on from a time alone", () =>
      Effect.gen(function* test() {
        for (const index of [1, 2, 3]) {
          const time = `2026-12-10T05:0${index}:00.000Z`;
          sentRows.push(archiveRow(index, "timed", time, "{}"));
        }
        const asked = { after: "all", before: "2026-12-10T05:03:00Z" };
        const { results } = yield* read(asked);
        expect(firstCells(results)).toEqual([uuidOf(2), uuidOf(1)]);
      }),
    );

    it.effect.each([
      ["before", "$pageview"],
      ["after", "opened"],
    ] as const)(
      "reads only what is %s a cursor among events that share a time and UUID",
      ([side, expected]) =>
        Effect.gen(function* test() {
          const time = "2026-12-10T05:01:00";
          for (const name of ["opened", "$pageview", "closed"]) {
            sentRows.push(archiveRow(1, name, `${time}.000Z`, "{}"));
          }
          const digest = createHash("md5").update("closed").digest("hex");
          const { results } = yield* read({
            select: ["uuid", "event"],
            after: "all",
            [side]: `${time}Z|${uuidOf(1)}|${digest}`,
          });
          expect(results).toEqual([[uuidOf(1), expected]]);
        }),
    );

    it.effect("refuses what it can't answer", () =>
      Effect.gen(function* test() {
        for (const asked of [
          { select: ["count()"] },
          { select: ["person"] },
          { orderBy: ["event"] },
          { personId: "nope" },
          { before: "2026-12-10T05:01:00Z|nope" },
          { before: `2026-12-10T05:01:00Z|${PERSON}|nope` },
          { before: `${CURSOR}|more` },
          { before: CURSOR.replace(/^[^|]+/u, "not a time") },
          { limit: 0 },
          { limit: 1001 },
          { properties: [] },
        ]) {
          expect((yield* ask(asked)).status, JSON.stringify(asked)).toBe(400);
        }
      }),
    );
  });
});
