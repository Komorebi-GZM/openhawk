import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { recordingsByDay } from "../../shared/recordings-by-day.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import { foldedApi } from "../testing/captured.ts";
import { onEachDatabase } from "../testing/databases.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { addProject } from "../testing/projects.ts";

const KEY = "phx_capture_to_read";
const TOKEN = "phc_a";

const Listed = Schema.Struct({
  results: Schema.Array(Schema.Struct({ id: Schema.String })),
});
const listed = Schema.decodeUnknownSync(Listed);

const perDay = Schema.decodeUnknownSync(
  Schema.Struct({
    results: Schema.Tuple([
      Schema.Struct({
        data: Schema.Array(Schema.Finite),
        days: Schema.Array(Schema.String),
      }),
    ]),
  }),
);

const dayAgo = (days: number) =>
  new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

const started = Effect.gen(function* () {
  yield* addProject(TOKEN, {
    settings: {
      session_recording_opt_in: true,
      test_account_filters: [
        {
          key: "email",
          type: "person",
          operator: "icontains",
          value: "ann@",
        },
      ],
    },
  });
  yield* addKey(KEY);
  const bucket = memoryBucket();
  const api = yield* foldedApi(bucketReplayStore(bucket));
  const post = (path: string, body: unknown) =>
    Effect.gen(function* () {
      const { status } = yield* api.call(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(status).toBe(200);
    });
  const at = new Date(Date.now() - 60_000).toISOString();
  return {
    bucket,
    fold: api.fold,
    events: (
      events: readonly {
        readonly event: string;
        readonly distinct_id: string;
        readonly timestamp?: string;
        readonly properties?: Readonly<Record<string, unknown>>;
      }[],
    ) =>
      post("/batch/", {
        api_key: TOKEN,
        batch: events.map((each) => ({ timestamp: at, ...each })),
      }),
    record: (sessionId: string, distinctId: string) =>
      post("/s/", [
        {
          event: "$snapshot",
          properties: {
            token: TOKEN,
            distinct_id: distinctId,
            $session_id: sessionId,
            $window_id: sessionId,
            $snapshot_data: [
              {
                type: 4,
                data: { href: "https://a.test/" },
                timestamp: Date.parse(at),
              },
              { type: 3, data: {}, timestamp: Date.parse(at) + 1000 },
            ],
          },
        },
      ]),
    api: (
      path: string,
      method: "DELETE" | "GET" | "PATCH" | "POST" = "GET",
      body?: unknown,
    ) =>
      Effect.map(
        api.call(`/api/projects/1/${path}`, {
          method,
          headers: {
            authorization: `Bearer ${KEY}`,
            "content-type": "application/json",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        ({ status, body: answer }) => ({ status, body: answer }),
      ),
  };
});

const filter = (each: Readonly<Record<string, unknown>>) =>
  `properties=${encodeURIComponent(JSON.stringify([{ type: "person", ...each }]))}`;

const thrown = (fn: string) => ({
  event: "$exception",
  distinct_id: "ann",
  properties: {
    $exception_list: [
      {
        type: "TypeError",
        value: fn,
        stacktrace: {
          type: "raw",
          frames: [
            {
              platform: "web:javascript",
              filename: "app.js",
              function: fn,
              in_app: true,
            },
          ],
        },
      },
    ],
  },
});

onEachDatabase("What was captured", (it) => {
  it.effect("lists, filters, finds and deletes people", () =>
    Effect.gen(function* () {
      const { api, events, fold } = yield* started;
      yield* events([
        {
          event: "$identify",
          distinct_id: "ann",
          properties: {
            $anon_distinct_id: "anon",
            $set: { email: "ann@a.test", plan: "paid" },
          },
        },
        {
          event: "$identify",
          distinct_id: "bob",
          properties: { $set: { email: "bob@b.test" } },
        },
      ]);
      yield* fold;
      const names = (path: string) => Effect.map(api(path), ({ body }) => body);
      const all = yield* names("persons/");
      expect(listed(all).results).toHaveLength(2);
      const ann = {
        results: [
          { distinct_ids: ["ann", "anon"], properties: { plan: "paid" } },
        ],
      };
      for (const path of [
        "persons/?distinct_id=anon",
        "persons/?search=ANN@",
        `persons/?${filter({ key: "email", operator: "regex", value: "^ann@" })}`,
        `persons/?${filter({ key: "plan", operator: "is_set", value: "is_set" })}`,
      ]) {
        const found = yield* names(path);
        expect(listed(found).results, path).toHaveLength(1);
        expect(found, path).toMatchObject({
          results: [{ properties: { plan: "paid" } }],
        });
      }
      const [person] = listed(yield* names("persons/?distinct_id=ann")).results;
      expect(yield* api(`persons/${person?.id}/`)).toMatchObject({
        status: 200,
        body: { properties: ann.results[0]?.properties },
      });
      expect(
        (yield* api(
          `persons/?${filter({ key: "email", operator: "regex", value: "(" })}`,
        )).status,
      ).toBe(400);
      expect(
        (yield* api(`persons/${person?.id}/?delete_events=true`, "DELETE"))
          .status,
      ).toBeLessThan(300);
      expect(listed(yield* names("persons/")).results).toHaveLength(1);
      expect(
        yield* api("query", "POST", {
          query: {
            kind: "HogQLQuery",
            query: "select distinct_id from events",
          },
        }),
      ).toMatchObject({ status: 200, body: { results: [["bob"]] } });
    }),
  );

  it.effect("lists, filters, counts and deletes recordings", () =>
    Effect.gen(function* () {
      const { api, bucket, events, fold, record } = yield* started;
      yield* events([
        {
          event: "$identify",
          distinct_id: "ann",
          properties: { $set: { email: "ann@a.test" } },
        },
      ]);
      yield* record("s-ann", "ann");
      yield* record("s-bob", "bob");
      yield* fold;
      const ids = (path: string) =>
        Effect.map(api(path), ({ body }) =>
          listed(body)
            .results.map(({ id }) => id)
            .toSorted(),
        );
      expect(yield* ids("session_recordings/")).toEqual(["s-ann", "s-bob"]);
      for (const query of [
        `distinct_ids=${encodeURIComponent('["ann"]')}`,
        `session_ids=${encodeURIComponent('["s-ann"]')}`,
        "filter_test_accounts=true",
      ]) {
        expect(yield* ids(`session_recordings/?${query}`), query).toEqual([
          "s-ann",
        ]);
      }
      const days = yield* api("query", "POST", {
        query: { kind: "HogQLQuery", query: recordingsByDay(7) },
      });
      expect(days.status).toBe(200);
      expect(JSON.stringify(days.body)).toContain(",2]");
      expect(
        (yield* api("session_recordings/s-ann/", "DELETE")).status,
      ).toBeLessThan(300);
      expect(yield* ids("session_recordings/")).toEqual(["s-bob"]);
      expect(
        [...bucket.objects.keys()].some((key) => key.includes("s-ann")),
      ).toBe(false);
    }),
  );

  it.effect("lists, reads and resolves issues, with their events", () =>
    Effect.gen(function* () {
      const { api, events, fold } = yield* started;
      yield* events([thrown("load"), thrown("load"), thrown("save")]);
      yield* fold;
      const page = yield* api("error_tracking/issues/");
      expect(page).toMatchObject({ status: 200, body: { count: 2 } });
      const one = yield* api("error_tracking/issues/?limit=1");
      expect(listed(one.body).results).toHaveLength(1);
      const [issue] = listed(page.body).results;
      const seen = yield* api("query", "POST", {
        query: {
          kind: "ErrorTrackingIssueEventsQuery",
          issueId: issue?.id,
          source: {
            kind: "EventsQuery",
            event: "$exception",
            select: ["*", "person_display_name"],
            where: [`issue_id = toUUID('${issue?.id}')`],
          },
        },
      });
      expect(seen.status).toBe(200);
      expect(JSON.stringify(seen.body)).toContain("TypeError");
      expect(
        yield* api(`error_tracking/issues/${issue?.id}/`, "PATCH", {
          status: "resolved",
        }),
      ).toMatchObject({ status: 200, body: { status: "resolved" } });
      const active = api("error_tracking/query/issues/", "POST", {
        status: "active",
        filterTestAccounts: false,
      });
      expect(yield* active).toMatchObject({
        body: { hasMore: false, results: [{ status: "active" }] },
      });
      yield* events([thrown("load"), thrown("save")]);
      yield* fold;
      expect(yield* active).toMatchObject({
        body: { results: [{ status: "active" }, { status: "active" }] },
      });
    }),
  );

  it.effect("counts days that start on the half hour from the events", () =>
    Effect.gen(function* () {
      const { api, events, fold } = yield* started;
      const visit = (time: string) => ({
        event: "visit",
        distinct_id: "ann",
        timestamp: `${dayAgo(3)}T${time}Z`,
      });
      yield* events([visit("18:29:59"), visit("18:30:00"), visit("18:31:00")]);
      yield* fold;
      const trend = {
        kind: "TrendsQuery",
        series: [{ kind: "EventsNode", event: "visit" }],
        dateRange: { date_from: "-7d", explicitDate: true },
        interval: "day",
        trendsFilter: { display: "ActionsLineGraph" },
      };
      const counted = (query: object) =>
        Effect.map(api("query", "POST", { query }), ({ body }) => {
          const [{ data, days }] = perDay(body).results;
          return days.flatMap((day, at) =>
            data[at] === 0 ? [] : [[day, data[at]]],
          );
        });
      yield* api("", "PATCH", { timezone: "Asia/Kolkata" });
      expect(yield* counted(trend)).toEqual([
        [dayAgo(3), 1],
        [dayAgo(2), 2],
      ]);
      expect(
        yield* counted({
          ...trend,
          modifiers: { convertToProjectTimezone: false },
        }),
      ).toEqual([[dayAgo(3), 3]]);
    }),
  );

  it.effect("counts events and answers queries by person and group", () =>
    Effect.gen(function* () {
      const { api, events, fold } = yield* started;
      yield* events([
        {
          event: "$groupidentify",
          distinct_id: "ann",
          properties: {
            $group_type: "company",
            $group_key: "acme",
            $group_set: { name: "Acme" },
          },
        },
        {
          event: "visit",
          distinct_id: "ann",
          properties: { $groups: { company: "acme" } },
        },
        { event: "visit", distinct_id: "bob" },
      ]);
      yield* fold;
      expect(yield* api("groups/?group_type_index=0")).toMatchObject({
        status: 200,
        body: {
          results: [{ group_key: "acme", group_properties: { name: "Acme" } }],
        },
      });
      const counts = yield* api("query", "POST", {
        query: {
          kind: "TrendsQuery",
          series: [{ kind: "EventsNode", event: "visit" }],
          dateRange: { date_from: "-2d", explicitDate: true },
          interval: "day",
          modifiers: { convertToProjectTimezone: false },
          trendsFilter: { display: "ActionsLineGraph" },
        },
      });
      expect(counts).toMatchObject({
        status: 200,
        body: { results: [{ count: 2, label: "visit" }] },
      });
      expect(
        yield* api("query", "POST", {
          query: {
            kind: "HogQLQuery",
            query:
              "select distinct_id from events where $group_0 = 'acme' and event = 'visit'",
          },
        }),
      ).toMatchObject({ status: 200, body: { results: [["ann"]] } });
    }),
  );

  it.effect("reads numbers under names that storage had to clean", () =>
    Effect.gen(function* () {
      const { api, events, fold } = yield* started;
      yield* events([
        {
          event: "sale",
          distinct_id: "ann",
          properties: { "net\u0000price": 10, "tax\uD800": 9.5 },
        },
      ]);
      yield* fold;
      const read = (columns: string) =>
        api("query", "POST", {
          query: { kind: "HogQLQuery", query: `select ${columns} from events` },
        });
      expect(
        yield* read("properties['net\uFFFDprice'], properties['tax\uFFFD']"),
      ).toMatchObject({ status: 200, body: { results: [[10, 9.5]] } });
      for (const name of ["net\u0000price", "tax\uD800"]) {
        expect(yield* read(`properties['${name}']`)).toMatchObject({
          status: 400,
          body: { code: "unsupported_character" },
        });
      }
    }),
  );
});
