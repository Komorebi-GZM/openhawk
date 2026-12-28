import { expect } from "@effect/vitest";
import { Deferred, Effect, Exit, Layer, Schema } from "effect";

import { bucketReplayStore, ReplayStore } from "../storage/replay-store.ts";
import { enforceRetention } from "../storage/retention.ts";
import { bucketSymbolStore, SymbolStore } from "../storage/symbol-store.ts";
import { onEachDatabase, portableSql } from "../testing/databases.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import {
  ALL_ISSUES,
  IN_UTC,
  during,
  EVENTS,
  issueId,
  issuePath,
  people,
  removeOn,
  seedIssue,
  send,
  untitledIssuePath,
} from "../testing/visibility.ts";
import { issueDetail, searchIssues } from "./issue-search.ts";

const DAYS_KEPT = 2558;
const QUERIES_AT_ONCE = 6;
const API_SLOTS = 3;

const Totals = Schema.Struct({
  results: Schema.Array(Schema.Array(Schema.Finite)),
});

const once =
  <Requirements>(change: Effect.Effect<unknown, unknown, Requirements>) =>
  (read: number): Effect.Effect<unknown, unknown, Requirements> =>
    read === 1 ? change : Effect.void;

const keepDays = (days: number) =>
  portableSql(
    `update projects set event_retention_days = ${days} where id = 1`,
  );

const retention = Effect.suspend(() => enforceRetention(new Date())).pipe(
  Effect.provide(
    Layer.merge(
      Layer.succeed(ReplayStore, bucketReplayStore(memoryBucket())),
      Layer.succeed(SymbolStore, bucketSymbolStore(memoryBucket())),
    ),
  ),
);

onEachDatabase("A lake read while visibility changes", (it) => {
  it.effect("runs again without a person deleted during it", () =>
    Effect.gen(function* test() {
      yield* seedIssue;
      const { answer, reads } = yield* during(
        send(EVENTS),
        removeOn({ 1: "user-1" }),
      );
      expect(answer.status).toBe(200);
      const seen = yield* people(answer.body);
      expect(seen).toContain("user-2");
      expect(seen).not.toContain("user-1");
      expect(reads.total).toBe(2);
    }),
  );

  it.effect(
    "answers 503 with Retry-After when another person is deleted during the rerun",
    () =>
      Effect.gen(function* test() {
        yield* seedIssue;
        const { answer, reads } = yield* during(
          send(EVENTS),
          removeOn({ 1: "user-1", 2: "user-2" }),
        );
        expect(answer.status).toBe(503);
        expect(answer.headers["retry-after"]).toBe("5");
        expect(answer.text).not.toContain("user-");
        expect(reads.total).toBe(2);
      }),
  );

  it.effect("isn't refused or rerun when the retention job runs", () =>
    Effect.gen(function* test() {
      yield* seedIssue;
      const { answer, reads } = yield* during(send(EVENTS), once(retention));
      expect(answer.status).toBe(200);
      expect(reads.total).toBe(1);
      expect(
        yield* portableSql(
          "select 1 from basin_retention where project_id = 1",
        ),
      ).toHaveLength(1);
    }),
  );

  it.effect("runs again when retention is shortened during it", () =>
    Effect.gen(function* test() {
      yield* seedIssue;
      const { answer, reads } = yield* during(send(EVENTS), once(keepDays(1)));
      expect(answer.status).toBe(200);
      expect(yield* people(answer.body)).toEqual([]);
      expect(reads.total).toBe(2);
    }),
  );

  it.effect(
    "runs again when retention is shortened, applied and restored during it",
    () =>
      Effect.gen(function* test() {
        yield* seedIssue;
        const { answer, reads } = yield* during(
          send(EVENTS),
          once(
            keepDays(1).pipe(
              Effect.andThen(retention),
              Effect.andThen(keepDays(DAYS_KEPT)),
            ),
          ),
        );
        expect(answer.status).toBe(200);
        expect(yield* people(answer.body)).toEqual([]);
        expect(reads.total).toBe(2);
      }),
  );

  it.effect(
    "drops an issue's title when the person it came from is deleted",
    () =>
      Effect.gen(function* test() {
        yield* seedIssue;
        const { answer, reads } = yield* during(
          send(yield* untitledIssuePath),
          removeOn({ 1: "user-2" }),
        );
        expect(answer.status).toBe(200);
        expect(answer.body).toMatchObject({ description: "seen by user-3" });
        expect(reads.total).toBe(2);
      }),
  );

  it.effect(
    "saves an issue update once when a person is deleted during it",
    () =>
      Effect.gen(function* test() {
        yield* seedIssue;
        const { answer, reads } = yield* during(
          send(yield* untitledIssuePath, {
            method: "PATCH",
            body: { status: "resolved" },
          }),
          removeOn({ 1: "user-2" }),
        );
        expect(answer.status).toBe(200);
        expect(answer.body).toMatchObject({
          status: "resolved",
          description: "seen by user-3",
        });
        expect(reads.total).toBe(3);
      }),
  );

  it.effect("doesn't ask to repeat an issue update that is already saved", () =>
    Effect.gen(function* test() {
      yield* seedIssue;
      const { answer, reads } = yield* during(
        send(yield* untitledIssuePath, {
          method: "PATCH",
          body: { status: "resolved" },
        }),
        removeOn({ 1: "user-1", 3: "user-2", 4: "user-3" }),
      );
      expect(reads.total).toBe(4);
      expect(
        yield* portableSql(
          "select status from error_issues where project_id = 1",
        ),
      ).toEqual([{ status: "resolved" }]);
      expect(answer.status).toBe(500);
      expect(answer.headers["retry-after"]).toBeUndefined();
      expect(answer.text).not.toContain("user-");
    }),
  );

  it.effect("saves a typed text after a deletion, as PostHog does", () =>
    Effect.gen(function* test() {
      yield* seedIssue;
      const path = yield* issuePath;
      yield* removeOn({ 1: "user-2" })(1);
      const typed = { name: "Checkout", description: "Missing person_key" };
      const { answer } = yield* during(
        send(path, { method: "PATCH", body: { ...typed, status: "resolved" } }),
        () => Effect.void,
      );
      expect(answer).toMatchObject({
        status: 200,
        body: { ...typed, status: "resolved" },
      });
      expect(answer.body).not.toHaveProperty("text_version");
    }),
  );

  it.effect("runs every read of an issue search again, not only the last", () =>
    Effect.gen(function* test() {
      yield* seedIssue;
      const { answer, reads } = yield* during(
        searchIssues(IN_UTC, { ...ALL_ISSUES, orderBy: "occurrences" }),
        removeOn({ 2: "user-2" }),
      );
      expect(answer.results).toMatchObject([
        {
          description: "seen by user-3",
          aggregations: { occurrences: 1, users: 1 },
        },
      ]);
      expect(reads.total).toBe(5);
    }),
  );

  it.effect(
    "runs every read of an issue's details again, not only the last",
    () =>
      Effect.gen(function* test() {
        yield* seedIssue;
        const { answer, reads } = yield* during(
          issueDetail(IN_UTC, yield* issueId, { date_from: "all" }),
          removeOn({ 2: "user-2" }),
        );
        expect(answer).toMatchObject({
          description: "seen by user-3",
          impact: { occurrences: 1, users: 1 },
        });
        expect(reads.total).toBe(5);
      }),
  );

  it.effect("reruns several queries at once within their slots", () =>
    Effect.gen(function* test() {
      yield* seedIssue;
      const removed = yield* Deferred.make<void>();
      const { answer, reads } = yield* during(
        Effect.forEach(
          Array.from({ length: QUERIES_AT_ONCE }, (_unused, at) => at),
          (at) =>
            send("/query/", {
              method: "POST",
              body: {
                query: {
                  kind: "HogQLQuery",
                  query: `select count() as total from events where event != 'panel-${at}'`,
                },
              },
            }),
          { concurrency: "unbounded" },
        ),
        (read) =>
          read === 1
            ? removeOn({ 1: "user-1" })(1).pipe(
                Effect.andThen(Deferred.done(removed, Exit.void)),
              )
            : Deferred.await(removed),
      );
      const totals = yield* Effect.forEach(answer, ({ body }) =>
        Schema.decodeUnknownEffect(Totals)(body),
      );
      expect(totals.map(({ results }) => results)).toEqual(
        Array.from({ length: QUERIES_AT_ONCE }, () => [[4]]),
      );
      expect(reads.total).toBe(QUERIES_AT_ONCE + API_SLOTS);
      expect(reads.most).toBe(API_SLOTS);
    }),
  );
});
