import { PgClient } from "@effect/sql-pg";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer, Result } from "effect";
import { PostHog } from "posthog-node";

import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "../testing/admin-database.ts";
import type { TestApp } from "../testing/app.ts";
import { call, testApp } from "../testing/app.ts";
import { at, pages, resetFold } from "../testing/fold-pages.ts";
import { capturedLogs } from "../testing/logs.ts";
import { setup, token } from "../testing/pipeline-sink.fixtures.ts";
import type { StreamRecord } from "./stream-record.ts";
import { decodeStreamRecord } from "./stream-record.ts";

const event = (index: number, name: string, properties: object) => ({
  uuid: `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`,
  event: name,
  distinct_id: "u",
  timestamp: at,
  properties,
});
const large = "x".repeat(500_000);
const body = JSON.stringify({
  api_key: token,
  batch: [
    event(1, "first", { large }),
    event(2, "$groupidentify", {
      $group_type: "org",
      $group_key: "acme",
      $group_set: "not an object",
    }),
    event(3, "second", { large, $groups: { org: "k".repeat(1700) } }),
  ],
});

const folded = (sent: readonly (readonly StreamRecord[])[]) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient;
    yield* resetFold(sql);
    const commit = pages(sql);
    for (const page of sent) {
      expect(
        yield* commit(
          page.map((row) =>
            Result.getOrThrow(decodeStreamRecord({ ...row, project_id: 1 })),
          ),
        ),
      ).toBe(true);
    }
    return yield* sql`select event, count::int from event_counts order by event`;
  });

layer(Layer.mergeAll(adminLayer, WebCryptoLayer, testApp), {
  excludeTestServices: true,
})("a large batch resent after its second send failed", (it) => {
  it.effect.each([
    ["was lost", 1],
    ["landed without an answer", 2],
  ] as const)("counts each event once when that send %s", ([, landed]) =>
    Effect.gen(function* () {
      const { sink, pages: sent, state } = setup();
      const post = call("/batch/", { method: "POST", body }, { sink });
      state.failAt = 2;
      expect((yield* post).status).toBe(503);
      const stored = sent.splice(0).slice(0, landed);
      state.failAt = 0;
      expect((yield* post).status).toBe(200);

      expect(yield* folded([...stored, ...sent])).toEqual([
        { event: "first", count: 1 },
        { event: "second", count: 1 },
      ]);
    }),
  );

  it.effect(
    "keeps what the Node SDK sent beside an event that is too big",
    () =>
      Effect.gen(function* () {
        const { sink, pages: sent } = setup();
        const context = yield* Effect.context<TestApp>();
        const statuses: number[] = [];
        const posthog = new PostHog(token, {
          host: "https://openhawk.example",
          flushAt: 100,
          flushInterval: 0,
          disableCompression: true,
          fetch: async (url, options) => {
            const answer = await Effect.runPromiseWith(context)(
              call(
                new URL(url).pathname,
                {
                  method: "POST",
                  body: await new Response(options.body).text(),
                  headers: options.headers,
                },
                { sink },
              ),
            );
            statuses.push(answer.status);
            return new Response(answer.text, answer);
          },
        });
        for (const [name, pad] of [
          ["one", ""],
          ["two", ""],
          ["huge", "x".repeat(1_100_000)],
          ["three", ""],
        ] as const) {
          posthog.capture({
            distinctId: "u",
            event: name,
            properties: { pad },
          });
        }
        yield* Effect.ignore(Effect.tryPromise(() => posthog.flush()));
        yield* Effect.promise(() => posthog.shutdown());
        expect(statuses).toEqual([200]);
        expect(yield* folded(sent)).toEqual(
          ["one", "three", "two"].map((name) => ({ event: name, count: 1 })),
        );
      }),
  );

  it.effect("counts once when an SDK halves the batch after each 413", () =>
    Effect.gen(function* () {
      const { sink, pages: sent } = setup();
      const one = event(1, "one", {});
      const two = event(2, "two", {});
      const huge = event(3, "huge", { pad: "x".repeat(1_100_000) });
      const three = event(4, "three", {});
      const statuses: number[] = [];
      for (const batch of [
        [one, two, huge, three],
        [one, two],
        [huge, three],
        [huge],
        [three],
      ]) {
        const answer = yield* call(
          "/batch/",
          { method: "POST", body: JSON.stringify({ api_key: token, batch }) },
          { sink },
        );
        statuses.push(answer.status);
      }
      expect(statuses).toEqual([413, 200, 413, 413, 200]);
      expect(yield* folded(sent)).toEqual(
        ["one", "three", "two"].map((name) => ({ event: name, count: 1 })),
      );
    }),
  );

  it.effect(
    "stores an $identify with a long anonymous ID, merging nobody",
    () =>
      Effect.gen(function* () {
        const { sink, pages: sent } = setup();
        const batch = [
          event(1, "$identify", { $anon_distinct_id: "a".repeat(5000) }),
        ];
        yield* call(
          "/batch/",
          { method: "POST", body: JSON.stringify({ api_key: token, batch }) },
          { sink },
        );
        expect(yield* folded(sent)).toEqual([{ event: "$identify", count: 1 }]);
        const sql = yield* PgClient.PgClient;
        expect(yield* sql`select distinct_id from person_distinct_ids`).toEqual(
          [{ distinct_id: "u" }],
        );
      }),
  );

  it.effect.each([
    [
      "key no index can hold",
      {
        $group_key: Array.from({ length: 1000 }, () =>
          crypto.randomUUID(),
        ).join(""),
      },
    ],
    ["set that is text", { $group_key: "acme", $group_set: "bad" }],
  ] as const)("folds past a stored group with a %s", ([, properties]) =>
    Effect.gen(function* () {
      const { sink, pages: sent } = setup();
      const batch = [
        event(1, "$groupidentify", { $group_type: "org", $group_key: "acme" }),
        event(2, "good", {}),
      ];
      yield* call(
        "/batch/",
        { method: "POST", body: JSON.stringify({ api_key: token, batch }) },
        { sink },
      );
      const stored = sent.map((page) =>
        page.map((row) =>
          row.event === "good"
            ? row
            : Result.getOrThrow(
                decodeStreamRecord({
                  ...row,
                  properties: JSON.stringify({
                    $group_type: "org",
                    ...properties,
                  }),
                }),
              ),
        ),
      );
      const logs = capturedLogs();
      expect(yield* logs.capture(folded(stored))).toEqual([
        { event: "$groupidentify", count: 1 },
        { event: "good", count: 1 },
      ]);
      expect(
        logs.lines.filter((line) =>
          line.includes("fold skipped stored group updates"),
        ),
      ).toEqual([expect.stringContaining('"count":1')]);
      const sql = yield* PgClient.PgClient;
      expect(yield* sql`select group_key from groups`).toEqual([]);
    }),
  );

  it.effect("counts events with odd names or an all-zero uuid", () =>
    Effect.gen(function* () {
      const { sink, pages: sent } = setup();
      const batch = [
        event(1, "   ", {}),
        event(2, "$recording_info", {}),
        event(3, "n".repeat(1700), {}),
        {
          ...event(4, "zeros", {}),
          uuid: "00000000-0000-0000-0000-000000000000",
        },
        event(5, "$exception", {
          $exception_list: [{ type: "X", value: "a".repeat(900_000) }],
        }),
      ];
      const answer = yield* call(
        "/batch/",
        { method: "POST", body: JSON.stringify({ api_key: token, batch }) },
        { sink },
      );
      expect(answer.status).toBe(200);
      const counts = yield* folded(sent);
      expect(counts).toHaveLength(5);
      expect(counts).toEqual(
        expect.arrayContaining(
          [
            "   ",
            "$recording_info",
            "n".repeat(200),
            "zeros",
            "$exception",
          ].map((name) => ({ event: name, count: 1 })),
        ),
      );
      const sql = yield* PgClient.PgClient;
      expect(yield* sql`select length(description) from error_issues`).toEqual([
        { length: 10_000 },
      ]);
    }),
  );
});
