import { PgClient } from "@effect/sql-pg";
import { beforeEach, describe, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { archiveCall, archiveRow } from "../testing/archive-events.ts";
import { hashedKey } from "../testing/keys.ts";
import { resetSentRows, sentRows } from "../testing/projected-stream.ts";

const KEY = "phx_events_list_key";
const OTHER_KEY = "phx_events_list_other";
const PERSON = "00000000-0000-4000-8000-0000000000b1";
const EVER = "1970-01-01T00:00:00Z";

const query = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(text));

const send = (path: string, key = KEY) =>
  Effect.map(
    archiveCall(
      `/api/projects${path}`,
      { headers: { authorization: `Bearer ${key}` } },
      { database: adminLayer },
    ),
    ({ status, body }) => ({ status, body }),
  );

const Listing = Schema.Struct({
  next: Schema.NullOr(Schema.String),
  results: Schema.Array(
    Schema.Struct({ id: Schema.String, timestamp: Schema.String }),
  ),
});
const decodeListing = Schema.decodeUnknownSync(Listing);

const list = (path: string) =>
  Effect.map(send(path), ({ status, body }) => {
    expect(status, path).toBe(200);
    return decodeListing(body);
  });

const ids = (path: string) =>
  Effect.map(list(path), ({ results }) => results.map((each) => each.id));

const uuidOf = (index: number) =>
  `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;

const event = (
  index: number,
  distinctId: string,
  hoursAgo: number,
  project = 1,
  name = "$pageview",
) =>
  archiveRow(
    index,
    name,
    new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
    JSON.stringify({ $current_url: `https://shop.test/${index}` }),
    { distinctId, project },
  );

beforeEach(() =>
  Effect.gen(function* reset() {
    resetSentRows();
    yield* query(
      "truncate basin_erasure, basin_retention, error_issues, person_distinct_ids, persons, api_keys, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name) values ('phc_events', 'one'), ('phc_events_other', 'two')",
    );
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash, scopes) values
        ('fixture-owner', ARRAY[1], 'one', '${yield* hashedKey(KEY)}', '{query:read,person:read}'),
        ('fixture-owner', ARRAY[1], 'query', '${yield* hashedKey("phx_query_only")}', '{query:read}'),
        ('fixture-owner', ARRAY[2], 'two', '${yield* hashedKey(OTHER_KEY)}', '{person:read}')`,
    );
    yield* query(
      `insert into persons (id, project_id, root_distinct_id, root_generation, properties) values ('${PERSON}', 1, 'ana', 0, '{"email": "ana@example.com"}')`,
    );
    yield* query(
      `insert into person_distinct_ids (project_id, distinct_id, person_id) values
        (1, 'ana', '${PERSON}'), (1, 'ana-phone', '${PERSON}')`,
    );
    for (const statement of [
      event(1, "ana", 1),
      event(2, "bob", 2),
      event(3, "ana-phone", 3, 1, "$autocapture"),
      event(4, "ana", 24 * 40),
      event(5, "ana", 4, 2),
    ]) {
      sentRows.push(statement);
    }
  }).pipe(Effect.provide(adminLayer)),
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })((it) => {
  describe("GET /api/projects/{id}/events/", () => {
    it.effect(
      "keeps exception events visible while an issue link is pending",
      () =>
        Effect.gen(function* test() {
          resetSentRows();
          const properties = JSON.stringify({
            $exception_issue_id: "submitted",
            $exception_fingerprint: "submitted",
          });
          sentRows.push(
            { ...event(6, "ana", 1, 1, "$exception"), properties },
            event(7, "ana", 2),
          );
          yield* query(
            "insert into error_issues(project_id,fingerprint,first_seen,last_seen) values (2,'paging',now(),now())",
          );
          const before = yield* send("/1/events/");
          expect(before.status).toBe(200);
          const decode = Schema.decodeUnknownSync(
            Schema.Struct({
              results: Schema.Array(
                Schema.Struct({
                  properties: Schema.Record(Schema.String, Schema.Unknown),
                }),
              ),
            }),
          );
          const { results } = decode(before.body);
          expect(results).toHaveLength(2);
          expect(results[0]?.properties).toEqual({
            $exception_fingerprint: "paging",
          });
          yield* query(
            "insert into error_issues(project_id,id,fingerprint,first_seen,last_seen) values (1,'00000000-0000-4000-8000-0000000000c1','paging',now(),now())",
          );
          expect(
            decode((yield* send("/1/events/")).body).results[0]?.properties,
          ).toMatchObject({
            $exception_issue_id: "00000000-0000-4000-8000-0000000000c1",
          });
        }),
    );
    it.effect(
      "rejects a missing archive fingerprint without a diagnostic",
      () =>
        Effect.gen(function* test() {
          sentRows.push({
            ...event(8, "ana", 1, 1, "$exception"),
            fingerprint: null,
          });
          expect((yield* send("/1/events/")).status).toBe(503);
        }),
    );
    it.effect("lists the elements a visitor clicked", () =>
      Effect.gen(function* test() {
        resetSentRows();
        const properties = JSON.stringify({
          $elements_chain: 'button.primary:nth-child="2"text="Buy";div',
        });
        sentRows.push({ ...event(6, "ana", 1), properties });
        expect((yield* send("/1/events/")).body).toMatchObject({
          results: [
            {
              elements: [
                {
                  tag_name: "button",
                  attr_class: ["primary"],
                  nth_child: 2,
                  text: "Buy",
                  order: 0,
                },
                { tag_name: "div", attr_class: null, order: 1 },
              ],
            },
          ],
        });
      }),
    );
    it.effect(
      "lists the last day's events, newest first, in PostHog's shape",
      () =>
        Effect.gen(function* test() {
          const { status, body } = yield* send("/1/events/");
          expect(status).toBe(200);
          expect(body).toMatchObject({
            next: null,
            results: [
              {
                id: uuidOf(1),
                distinct_id: "ana",
                event: "$pageview",
                properties: { $current_url: "https://shop.test/1" },
                person: null,
                elements: [],
                elements_chain: "",
              },
              { id: uuidOf(2) },
              { id: uuidOf(3) },
            ],
          });
          const [first] = decodeListing(body).results;
          expect(first?.timestamp).toMatch(
            /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{6})?\+00:00$/u,
          );
        }),
    );

    it.effect("lists a person's events under all their distinct IDs", () =>
      Effect.gen(function* test() {
        expect(yield* ids(`/1/events/?person_id=1&after=${EVER}`)).toEqual([
          uuidOf(1),
          uuidOf(3),
          uuidOf(4),
        ]);
        expect(yield* ids("/1/events/?person_id=1")).toEqual([
          uuidOf(1),
          uuidOf(3),
        ]);
        expect(yield* ids("/1/events/?distinct_id=bob")).toEqual([uuidOf(2)]);
        expect(yield* ids("/1/events/?event=%24autocapture")).toEqual([
          uuidOf(3),
        ]);
      }),
    );

    it.effect("pages by offset, and links the next page by time", () =>
      Effect.gen(function* test() {
        const first = yield* list(`/1/events/?after=${EVER}&limit=2`);
        expect(first.results.map((each) => each.id)).toEqual([
          uuidOf(1),
          uuidOf(2),
        ]);
        expect(first.next).not.toBeNull();
        const next = new URL(first.next ?? "");
        expect(next.searchParams.get("offset")).toBe("1");
        expect(
          Date.parse(next.searchParams.get("before") ?? ""),
        ).toBeGreaterThanOrEqual(
          Date.parse(first.results.at(-1)?.timestamp ?? ""),
        );
        expect(yield* ids(`/1/events/${next.search}`)).toEqual([
          uuidOf(3),
          uuidOf(4),
        ]);
        expect(
          yield* list(`/1/events/?after=${EVER}&limit=2&offset=2`),
        ).toMatchObject({ next: null });
        expect(yield* ids(`/1/events/?after=${EVER}&limit=2&offset=2`)).toEqual(
          [uuidOf(3), uuidOf(4)],
        );
      }),
    );

    it.effect("lists only the project's own events", () =>
      Effect.gen(function* test() {
        expect(yield* ids(`/1/events/?after=${EVER}`)).not.toContain(uuidOf(5));
        expect((yield* send("/2/events/")).status).toBe(403);
      }),
    );

    it.effect(
      "keeps microseconds in the next link, so no event between pages is lost",
      () =>
        Effect.gen(function* test() {
          resetSentRows();
          sentRows.push(
            archiveRow(11, "a", "2026-12-01T10:00:00.123456Z", "{}"),
            archiveRow(12, "b", "2026-12-01T10:00:00.123455Z", "{}"),
            archiveRow(13, "c", "2026-12-01T10:00:00.123Z", "{}"),
          );
          const first = yield* list(`/1/events/?after=${EVER}&limit=1`);
          expect(first.results[0]?.timestamp).toBe(
            "2026-12-01T10:00:00.123456+00:00",
          );
          const second = yield* list(
            `/1/events/${new URL(first.next ?? "").search}`,
          );
          expect(second.results.map((each) => each.id)).toEqual([uuidOf(12)]);
          expect(
            yield* ids(`/1/events/${new URL(second.next ?? "").search}`),
          ).toEqual([uuidOf(13)]);
        }),
    );

    it.effect("doesn't repeat an event when a newer one arrives", () =>
      Effect.gen(function* test() {
        const range = `after=2026-12-01T00:00:00Z&before=2026-12-31T00:00:00Z`;
        resetSentRows();
        sentRows.push(
          archiveRow(21, "a", "2026-12-02T10:00:00Z", "{}"),
          archiveRow(22, "b", "2026-12-02T09:00:00Z", "{}"),
        );
        const first = yield* list(`/1/events/?${range}&limit=1`);
        expect(first.results.map((each) => each.id)).toEqual([uuidOf(21)]);
        sentRows.push(archiveRow(23, "c", "2026-12-02T11:00:00Z", "{}"));
        expect(
          yield* ids(`/1/events/${new URL(first.next ?? "").search}`),
        ).toEqual([uuidOf(22)]);
      }),
    );

    it.effect("includes the person's display fields when asked", () =>
      Effect.gen(function* test() {
        const { body } = yield* send(
          `/1/events/?person_id=1&include_person=true&limit=1`,
        );
        expect(body).toMatchObject({
          results: [
            {
              person: {
                is_identified: false,
                distinct_ids: ["ana"],
                properties: { email: "ana@example.com" },
              },
            },
          ],
        });
        expect(
          yield* send("/1/events/?distinct_id=bob&include_person=true"),
        ).toMatchObject({ body: { results: [{ person: null }] } });
      }),
    );

    it.effect("lists events past now when before asks for them", () =>
      Effect.gen(function* test() {
        sentRows.push(event(6, "ana", -20));
        expect(yield* ids(`/1/events/?person_id=1`)).not.toContain(uuidOf(6));
        expect(
          (yield* ids(
            `/1/events/?person_id=1&after=${EVER}&before=9999-12-31T23:59:59Z`,
          ))[0],
        ).toBe(uuidOf(6));
      }),
    );

    it.effect(
      "reads an impossible precise time like any other unreadable time",
      () =>
        Effect.gen(function* test() {
          for (const impossible of [
            "2026-13-01T00:00:00.123456Z",
            "2026-02-30T00:00:00.123456Z",
            "2026-02-01T24:00:00.123456Z",
            "2026-02-01T00:00:00.123456+16:00",
            "2026-02-01T00:00:00.123456-03:60",
          ]) {
            expect(
              (yield* send(
                `/1/events/?before=${encodeURIComponent(impossible)}`,
              )).status,
              impossible,
            ).toBe(200);
          }
        }),
    );

    it.effect("requires person:read only for expanded person data", () =>
      Effect.gen(function* test() {
        expect((yield* send("/1/events/", "phx_query_only")).status).toBe(200);
        expect(
          (yield* send("/1/events/?include_person=true", "phx_query_only"))
            .status,
        ).toBe(403);
      }),
    );
    it.effect("needs the query:read scope", () =>
      Effect.gen(function* test() {
        yield* query(
          "update api_keys set scoped_teams = ARRAY[1] where name = 'two'",
        );
        expect((yield* send("/1/events/", OTHER_KEY)).status).toBe(403);
      }),
    );

    it.effect('takes orderBy=["-timestamp"], its own order', () =>
      Effect.gen(function* test() {
        const order = `orderBy=${encodeURIComponent('["-timestamp"]')}`;
        const newestFirst = yield* ids(`/1/events/?after=${EVER}`);
        expect(newestFirst.length).toBeGreaterThan(1);
        expect(yield* ids(`/1/events/?after=${EVER}&${order}`)).toEqual(
          newestFirst,
        );
        const first = yield* list(`/1/events/?after=${EVER}&limit=1&${order}`);
        expect(
          yield* ids(`/1/events/${new URL(first.next ?? "").search}`),
        ).toEqual(newestFirst.slice(1, 2));
      }),
    );

    it.effect("refuses filters it can't read", () =>
      Effect.gen(function* test() {
        for (const bad of [
          "person_id=nope",
          "properties=%5B%7B%22key%22%3A%22a%22%7D%5D",
          "select=%5B%22event%22%5D",
          "where=%5B%22true%22%5D",
          "orderBy=%5B%22timestamp%22%5D",
          "orderBy=%5B%22-timestamp%22%2C%22event%22%5D",
          "orderBy=-timestamp",
          "orderBy=%5B%5D",
          "format=csv",
          "limit=abc",
          "limit=-1",
          "offset=1.5",
          "event=a%00b",
          "distinct_id=a%00b",
        ]) {
          const { status, body } = yield* send(`/1/events/?${bad}`);
          expect(status, bad).toBe(400);
          expect(body, bad).toMatchObject({ type: "validation_error" });
        }
      }),
    );
  });
});
