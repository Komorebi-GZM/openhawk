import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { bucketReplayStore } from "../storage/replay-store.ts";
import { foldedApi } from "../testing/captured.ts";
import { onEachDatabase } from "../testing/databases.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { addProject } from "../testing/projects.ts";

const KEY = "phx_events_query";
const TOKEN = "phc_a";
const TRUE_IN_SQLITE = 1;

const tables = Schema.decodeUnknownSync(
  Schema.Struct({ results: Schema.Array(Schema.Array(Schema.Unknown)) }),
);
const listed = Schema.decodeUnknownSync(
  Schema.Struct({
    results: Schema.Tuple([Schema.Struct({ id: Schema.String })]),
  }),
);

const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

const sale = (minute: number, properties: object) => ({
  event: "sale",
  distinct_id: `buyer-${minute}`,
  timestamp: `${day}T12:0${minute}:00Z`,
  properties,
});

const captured = (events: readonly object[]) =>
  Effect.gen(function* () {
    yield* addProject(TOKEN);
    yield* addKey(KEY);
    const { call, fold } = yield* foldedApi(bucketReplayStore(memoryBucket()));
    const { status } = yield* call("/batch/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ api_key: TOKEN, batch: events }),
    });
    expect(status).toBe(200);
    yield* fold;
    const headers = {
      authorization: `Bearer ${KEY}`,
      "content-type": "application/json",
    };
    return {
      get: (path: string) => call(`/api/projects/1/${path}`, { headers }),
      ask: (query: object) =>
        call("/api/projects/1/query/", {
          method: "POST",
          headers,
          body: JSON.stringify({ query }),
        }),
    };
  });

const everything = (select: readonly string[]) => ({
  kind: "EventsQuery",
  select,
  after: "all",
});

onEachDatabase("An events query", (it) => {
  it.effect("types properties as SQL does", () =>
    Effect.gen(function* () {
      const { ask } = yield* captured([
        sale(1, { price: 12, paid: true, due: "2026-12-14T10:20:30Z" }),
        sale(2, { price: "oops", paid: "maybe", due: "soon", list: [1.5] }),
      ]);
      const properties = [
        "properties.price",
        "properties.paid",
        "properties.due",
        "properties.list",
      ];
      const asked = yield* ask(everything(["timestamp", ...properties]));
      const sql = yield* ask({
        kind: "HogQLQuery",
        query: `select ${properties.join(", ")} from events order by timestamp desc`,
      });
      expect(asked).toMatchObject({
        status: 200,
        body: {
          types: [
            "DateTime64(6, 'UTC')",
            "Nullable(Float64)",
            "Nullable(Bool)",
            "Nullable(DateTime64(6, 'UTC'))",
            "Nullable(String)",
          ],
          results: [
            [`${day}T12:02:00Z`, null, null, null, "[1.5]"],
            [
              `${day}T12:01:00Z`,
              12,
              TRUE_IN_SQLITE,
              "2026-12-14T10:20:30Z",
              null,
            ],
          ],
        },
      });
      expect(tables(asked.body).results.map((row) => row.slice(1))).toEqual(
        tables(sql.body).results,
      );
    }),
  );

  it.effect("reads a property as the text that was sent", () =>
    Effect.gen(function* () {
      const sent = ["true", "Buy", "2026-12-14", String.raw`it's \ here`];
      const { ask } = yield* captured([
        ...sent.map((text, index) => sale(index + 1, { $el_text: text })),
        sale(5, {}),
      ]);
      const { status, body } = yield* ask(
        everything([
          "timestamp",
          "properties.$el_text",
          "JSONExtractString(properties, '$el_text')",
        ]),
      );
      expect(status).toBe(200);
      const rows = tables(body).results.toReversed();
      expect(rows.map(([, typed]) => typed)).toEqual([
        TRUE_IN_SQLITE,
        null,
        null,
        null,
        null,
      ]);
      expect(rows.map(([, , text]) => text)).toEqual([...sent, ""]);
    }),
  );

  it.effect("names an event's group and issue", () =>
    Effect.gen(function* () {
      const { ask, get } = yield* captured([
        {
          event: "$groupidentify",
          distinct_id: "ann",
          properties: { $group_type: "company", $group_key: "acme" },
        },
        {
          event: "visit",
          distinct_id: "ann",
          properties: { $groups: { company: "acme" } },
        },
        {
          event: "$exception",
          distinct_id: "ann",
          properties: { $exception_list: [{ type: "Error", value: "oops" }] },
        },
      ]);
      const [issue] = listed(
        (yield* get("error_tracking/issues/")).body,
      ).results;
      const { body } = yield* ask(
        everything([
          "event",
          "properties.$group_0",
          "properties.$exception_issue_id",
        ]),
      );
      expect(tables(body).results).toEqual(
        expect.arrayContaining([
          ["visit", "acme", null],
          ["$exception", null, issue.id],
        ]),
      );
    }),
  );

  it.effect("reads a property named like JavaScript's own", () =>
    Effect.gen(function* () {
      const { ask } = yield* captured([
        sale(1, { constructor: "chair" }),
        sale(2, {}),
      ]);
      const { body } = yield* ask(
        everything(["timestamp", "properties.constructor", "uuid"]),
      );
      expect(body).toMatchObject({
        types: ["DateTime64(6, 'UTC')", "Nullable(String)", "UUID"],
      });
      expect(tables(body).results.map(([, value]) => value)).toEqual([
        null,
        "chair",
      ]);
    }),
  );

  it.effect(
    "sorts by its first column when it neither selects nor sorts by time",
    () =>
      Effect.gen(function* () {
        const { ask } = yield* captured([
          sale(1, { price: 9 }),
          sale(2, { price: 10 }),
          sale(3, { price: 8 }),
        ]);
        const prices = { ...everything(["properties.price"]), limit: 2 };
        expect(yield* ask(prices)).toMatchObject({
          body: { results: [[8], [9]], hasMore: true, nextCursor: null },
        });
        expect(yield* ask({ ...prices, offset: 2 })).toMatchObject({
          body: { results: [[10]], hasMore: false, nextCursor: null },
        });
        expect(
          yield* ask({ ...prices, orderBy: ["timestamp DESC"] }),
        ).toMatchObject({
          body: { results: [[8], [10]], hasMore: true, nextCursor: null },
        });
      }),
  );

  it.effect.each(["event", "before", "after", "personId"])(
    "takes an empty %s as none",
    (name) =>
      Effect.gen(function* () {
        const { ask } = yield* captured([
          { event: "visit", distinct_id: "ann" },
        ]);
        const { status, body } = yield* ask({
          ...everything(["distinct_id"]),
          [name]: "",
        });
        expect(status).toBe(200);
        expect(tables(body).results).toEqual([["ann"]]);
      }),
  );
});
