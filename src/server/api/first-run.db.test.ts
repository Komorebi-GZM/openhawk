import { beforeEach, expect, layer } from "@effect/vitest";
import type { EveryAppUser } from "@every-app/sdk/server";
import { Effect, Exit, Layer } from "effect";

import {
  TEST_ERROR_DISTINCT_ID,
  TEST_ERROR_PATH,
  testErrorBatch,
  testErrorEvent,
} from "../errors/test-error.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { call, testApp } from "../testing/app.ts";
import { OTHER_PROJECT_KEY, OWNER_KEY, query } from "../testing/dashboards.ts";
import {
  arrived,
  at,
  capture,
  event,
  ingested,
  ingestedEvent,
  pooled,
  resetFirstRun,
  services,
  sinkOn,
  snapshot,
  write,
} from "../testing/first-run.ts";
import { sentProperties, sentRows } from "../testing/projected-stream.ts";
import { listed, signedIn } from "../testing/users.ts";

beforeEach(resetFirstRun);

const block = (minute: string, ms: number, session: string) =>
  ingested(
    "phc_one",
    "$snapshot",
    at(`2026-12-07T12:${minute}:00.000Z`),
    snapshot(session, ms),
  );

const newerSession = (token: string) =>
  write([
    ingested(
      token,
      "$pageview",
      at("2026-12-07T12:00:00.000Z", "2026-12-07T08:00:00.000Z"),
    ),
  ]);
const olderSession = (token: string) =>
  write([
    ingested(
      token,
      "$pageview",
      at("2026-12-07T11:00:00.000Z", "2026-12-07T13:00:00.000Z"),
    ),
  ]);

layer(Layer.merge(services, testApp), { excludeTestServices: true })(
  "what has arrived for a project",
  (it) => {
    it.effect("says nothing has arrived yet for a new project", () =>
      Effect.gen(function* test() {
        expect(yield* ingestedEvent()).toBe(false);
      }),
    );

    it.effect("marks events received when capture stores them", () =>
      Effect.gen(function* test() {
        const when = at("2026-12-07T12:00:00.000Z", "2026-12-07T09:00:00.000Z");
        yield* write([
          ingested("phc_one", "$pageview", when),
          ingested("phc_one", "$exception", when, {
            $exception_list: [{ type: "TypeError", value: "boom" }],
          }),
          ingested("phc_one", "$snapshot", when, snapshot("s-1", 1)),
        ]);

        expect(yield* arrived()).toBe("2026-12-07T12:00:00Z");
        expect(yield* ingestedEvent()).toBe(true);
        expect(yield* ingestedEvent(2, OTHER_PROJECT_KEY)).toBe(false);
      }),
    );

    it.effect(
      "keeps first seen as the earliest receipt, whatever order batches arrive in",
      () =>
        Effect.gen(function* test() {
          yield* newerSession("phc_one");
          yield* olderSession("phc_one");
          yield* olderSession("phc_two");
          yield* newerSession("phc_two");
          expect(yield* arrived(1)).toBe("2026-12-07T11:00:00Z");
          expect(yield* arrived(2)).toBe("2026-12-07T11:00:00Z");
        }),
    );

    it.effect("doesn't count a recording as the project's first event", () =>
      Effect.gen(function* test() {
        yield* write([block("00", 1, "s-1")]);
        expect(yield* arrived()).toBeNull();
        expect(yield* ingestedEvent()).toBe(false);
      }),
    );

    it.effect("stays received after all of a project's events expire", () =>
      Effect.gen(function* test() {
        expect(
          (yield* capture("/e/", event("phc_one", "$pageview"))).status,
        ).toBe(200);
        expect(sentRows).toHaveLength(1);
        const [sent] = sentRows;
        if (!sent) {
          throw new Error("No captured event");
        }
        yield* query(`insert into basin_retention(project_id,expired_before)
            values (1,'2026-12-08T00:00:00Z')
            on conflict (project_id) do update set expired_before = excluded.expired_before`);
        expect(Date.parse(sent.timestamp)).toBeLessThan(
          Date.parse("2026-12-08T00:00:00Z"),
        );
        yield* query("delete from event_counts where project_id = 1");
        expect(yield* ingestedEvent()).toBe(true);
      }),
    );

    it.effect(
      "doesn't count a test error as the app's capture working, though it opens an issue",
      () =>
        Effect.gen(function* test() {
          const uuid = "0193b6a0-0000-7000-8000-000000000001";
          const answer = yield* capture(
            TEST_ERROR_PATH,
            testErrorBatch("phc_one", uuid, new Date("2026-12-07T12:00:00Z")),
          );
          expect(answer.status).toBe(200);
          expect(yield* ingestedEvent()).toBe(false);
          const issues = yield* query<{ readonly name: string }>(
            "select name from error_issues where project_id = 1",
          );
          expect(issues).toEqual([{ name: "OpenHawkTestError" }]);
          expect(
            yield* query(
              "select uuid::text from basin_receipts where project_id = 1 and event = '$exception'",
            ),
          ).toEqual([{ uuid }]);
          const kept = sentRows.map((row) => ({
            uuid: row.uuid,
            distinct_id: row.distinct_id,
            has_token: Object.hasOwn(sentProperties(row.properties), "token"),
          }));
          expect(kept).toEqual([
            { uuid, distinct_id: TEST_ERROR_DISTINCT_ID, has_token: false },
          ]);
        }),
    );

    it.effect("doesn't take an ordinary exception for a test error", () =>
      Effect.gen(function* test() {
        const uuid = "0193b6a0-0000-7000-8000-000000000001";
        const sent = testErrorEvent(uuid, new Date());
        yield* capture(TEST_ERROR_PATH, {
          api_key: "phc_one",
          batch: [
            { ...sent, properties: { ...sent.properties, distinct_id: "ann" } },
          ],
        });
        expect(yield* ingestedEvent()).toBe(true);
      }),
    );
  },
);

const ROUNDS = 40;
const PARALLEL_ROUNDS = 4;
const ROUND_MS = 120_000;

layer(Layer.mergeAll(sinkOn(pooled), adminLayer, testApp), {
  excludeTestServices: true,
})("concurrent capture", (it) => {
  it.effect(
    "stores events and replay of one session from parallel requests without a deadlock",
    () =>
      Effect.gen(function* test() {
        const results = yield* Effect.forEach(
          Array.from({ length: ROUNDS }, (_unused, round) => round),
          (round) => {
            const when = at(
              new Date(
                Date.parse("2026-12-07T12:00:00Z") + round * ROUND_MS,
              ).toISOString(),
            );
            const session = `s-${round % 2}`;
            return Effect.exit(
              Effect.all(
                [
                  write([
                    ingested("phc_one", "$pageview", when, {
                      $session_id: session,
                    }),
                    ingested(
                      "phc_one",
                      "$snapshot",
                      when,
                      snapshot(session, round),
                    ),
                  ]),
                  write([
                    ingested(
                      "phc_one",
                      "$snapshot",
                      when,
                      snapshot(session, round + ROUND_MS),
                    ),
                  ]),
                ],
                { concurrency: 2 },
              ),
            );
          },
          { concurrency: PARALLEL_ROUNDS },
        );
        expect(results.filter((result) => Exit.isFailure(result))).toEqual([]);
        expect(yield* arrived()).not.toBeNull();
      }),
  );
});

layer(Layer.merge(services, testApp), { excludeTestServices: true })(
  "waking the fold from GET /api/projects/{id}",
  (it) => {
    it.effect(
      "wakes it only while a signed-in member waits for the project's first event",
      () =>
        Effect.gen(function* test() {
          let woken = 0;
          const wakes = (
            path: string,
            user: EveryAppUser | null,
            headers: Readonly<Record<string, string>> = {},
          ) =>
            Effect.gen(function* read() {
              const before = woken;
              const answer = yield* call(
                `/api/projects/${path}`,
                { headers },
                {
                  database: adminLayer,
                  user,
                  members: [
                    listed("alice", "member"),
                    listed("olive", "owner"),
                  ],
                  wakeFold: Effect.sync(() => {
                    woken += 1;
                  }),
                },
              );
              return [answer.status, woken - before];
            });
          const alice = signedIn("alice", "member");
          expect(yield* wakes("1/", null)).toEqual([401, 0]);
          expect(yield* wakes("999/", alice)).toEqual([404, 0]);
          expect(
            yield* wakes("1/", null, {
              authorization: `Bearer ${OWNER_KEY}`,
            }),
          ).toEqual([200, 0]);
          expect(yield* wakes("1/", alice)).toEqual([200, 1]);
          yield* write([
            ingested("phc_one", "$pageview", at("2026-12-07T12:00:00.000Z")),
          ]);
          expect(yield* wakes("1/", alice)).toEqual([200, 0]);
        }),
    );
  },
);
