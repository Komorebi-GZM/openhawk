import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Option } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";

import { SQL_ANSWERS } from "../../server/api/lake-answers.ts";
import { withinDeadline } from "../../server/hawkql/admission.ts";
import type { LakeReadFailure } from "../../server/storage/basin-reader.ts";
import { earlyReadContract } from "../../server/storage/early-read.contract.ts";
import { eventQueryContract } from "../../server/storage/event-query.contract.ts";
import type { QueryRows } from "../../server/storage/event-query.ts";
import {
  QueryRefused,
  QueryUnavailable,
} from "../../server/storage/event-query.ts";
import { sentTextContract } from "../../server/storage/sent-text.contract.ts";
import { logged } from "../../server/testing/logs.ts";
import { openStandIn } from "../../server/testing/query-stand-in.ts";
import { basinEventQuery } from "./event-query.ts";

const LAKE = Option.some({
  bucket: { get: async () => null, head: async () => null },
  catalog: {
    accountId: "test",
    bucket: "test",
    warehouse: "the-warehouse",
    catalogUri: "https://lake.invalid/catalog",
    sqlUrl: "https://lake.invalid/sql",
  },
  token: "the-token",
});

const answering = (status: number, body: unknown) =>
  basinEventQuery(
    LAKE,
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json(body, { status })),
        ),
      ),
    ),
  );

const refusal = (status: number, code: number) => ({
  status,
  body: { success: false, errors: [{ code, message: "refused" }] },
});
const UNPROCESSABLE = refusal(422, 60_104);
const ONE_ROW = {
  status: 200,
  body: { success: true, result: { rows: [{ total: 1 }] } },
};

const answeringInTurn = (
  answers: readonly { readonly status: number; readonly body: unknown }[],
  tookMs = 0,
) => {
  const sent = { count: 0 };
  const client = HttpClient.make((request) =>
    Effect.suspend(() => {
      const answer = answers[sent.count] ?? refusal(500, 0);
      sent.count += 1;
      return Effect.as(
        Effect.sleep(tookMs),
        HttpClientResponse.fromWeb(
          request,
          Response.json(answer.body, { status: answer.status }),
        ),
      );
    }),
  );
  const { run } = basinEventQuery(
    LAKE,
    Layer.succeed(HttpClient.HttpClient, client),
  );
  return { sent, read: run("SELECT 1") };
};

const settled = <Value, Failure>(read: Effect.Effect<Value, Failure>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.result(read));
    yield* TestClock.adjust("2 minutes");
    return yield* Fiber.join(fiber);
  });

describe("a read Basin refuses as unprocessable", () => {
  it.effect("is sent once more, and answers if that passes", () =>
    Effect.gen(function* () {
      const { read, sent } = answeringInTurn([UNPROCESSABLE, ONE_ROW]);
      expect((yield* read).rows).toEqual([{ total: 1 }]);
      expect(sent.count).toBe(2);
    }),
  );

  it.effect("fails with the usual 503 when refused twice", () =>
    Effect.gen(function* () {
      const { read, sent } = answeringInTurn([
        UNPROCESSABLE,
        UNPROCESSABLE,
        ONE_ROW,
      ]);
      const failing: Effect.Effect<QueryRows, LakeReadFailure> = read;
      expect(
        yield* Effect.flip(Effect.catchTags(failing, SQL_ANSWERS)),
      ).toMatchObject({
        status: 503,
        code: "clickhouse_at_capacity",
        detail: "Basin query failed",
      });
      expect(sent.count).toBe(2);
    }),
  );

  it.effect("is logged once for each time it is sent again", () =>
    logged((lines) =>
      Effect.gen(function* () {
        for (const answers of [
          [ONE_ROW],
          [UNPROCESSABLE, ONE_ROW],
          [UNPROCESSABLE, UNPROCESSABLE],
        ]) {
          yield* Effect.result(answeringInTurn(answers).read);
        }
        expect(
          lines.filter((line) => line.includes("sent once more")),
        ).toHaveLength(2);
      }),
    ),
  );

  it.effect("is the only failure that is sent again", () =>
    Effect.gen(function* () {
      const tries: Record<string, number> = {};
      for (const [status, code] of [
        [422, 60_104],
        [422, 40_015],
        [422, 40_001],
        [400, 40_003],
        [429, 10_000],
        [500, 80_001],
        [504, 0],
      ] as const) {
        const { read, sent } = answeringInTurn([
          refusal(status, code),
          ONE_ROW,
        ]);
        yield* Effect.result(read);
        tries[`${status} ${code}`] = sent.count;
      }
      expect(tries).toEqual({
        "422 60104": 2,
        "422 40015": 1,
        "422 40001": 1,
        "400 40003": 1,
        "429 10000": 1,
        "500 80001": 1,
        "504 0": 1,
      });
    }),
  );

  it.effect("isn't sent again when the refusal took over 5 seconds", () =>
    Effect.gen(function* () {
      const tries: number[] = [];
      for (const tookMs of [4900, 5100]) {
        const { read, sent } = answeringInTurn(
          [UNPROCESSABLE, ONE_ROW],
          tookMs,
        );
        yield* settled(read);
        tries.push(sent.count);
      }
      expect(tries).toEqual([2, 1]);
    }),
  );

  it.effect("isn't sent again with under 5 seconds of the limit left", () =>
    Effect.gen(function* () {
      const tries: number[] = [];
      for (const waitedMs of [52_900, 53_100]) {
        const { read, sent } = answeringInTurn([UNPROCESSABLE, ONE_ROW], 2000);
        yield* settled(
          withinDeadline(Effect.andThen(Effect.sleep(waitedMs), read)),
        );
        tries.push(sent.count);
      }
      expect(tries).toEqual([2, 1]);
    }),
  );

  it.effect("still stops at the limit while it is being sent again", () =>
    Effect.gen(function* () {
      const { read, sent } = answeringInTurn([UNPROCESSABLE, ONE_ROW], 5000);
      const fiber = yield* Effect.forkChild(
        Effect.flip(
          withinDeadline(Effect.andThen(Effect.sleep("50 seconds"), read)),
        ),
      );
      yield* TestClock.adjust("60 seconds");
      expect(yield* Fiber.join(fiber)).toMatchObject({ status: 504 });
      expect(sent.count).toBe(2);
    }),
  );
});

describe("Basin", () => {
  eventQueryContract((records, builds) =>
    Effect.sync(() => openStandIn(records, builds)),
  );
  earlyReadContract((records, builds) =>
    Effect.sync(() => openStandIn(records, builds)),
  );
  sentTextContract((records, builds) =>
    Effect.sync(() => openStandIn(records, builds)),
  );

  it.effect("names each column's type from the schema Basin sends", () =>
    Effect.gen(function* () {
      const query = answering(200, {
        success: true,
        result: {
          schema: [
            { name: "total", descriptor: { type: { name: "int64" } } },
            { name: "day" },
          ],
          rows: [{ total: 1, day: "2026-12-07" }],
        },
      });
      expect(yield* query.run("SELECT 1")).toEqual({
        columns: ["total", "day"],
        types: ["int64", "unknown"],
        rows: [{ total: 1, day: "2026-12-07" }],
      });
    }),
  );

  it.effect("says why when a query would scan too much", () =>
    Effect.gen(function* () {
      const query = answering(422, {
        success: false,
        errors: [{ code: 40_015, message: "scan budget exceeded" }],
      });
      const failure = yield* Effect.flip(query.run("SELECT 1"));
      expect(failure).toBeInstanceOf(QueryRefused);
      expect(failure.message).toBe(
        "This query would scan too much data. Choose a shorter time range, count one distinct thing per query, or leave out OVER () across all events.",
      );
    }),
  );

  it.effect.each([
    [
      "Cannot cast string 'HawkQL arrayJoin() takes arrays of at most 100 elements; this query reads a longer one.' to value of Int64 type",
      "HawkQL arrayJoin() takes arrays of at most 100 elements; this query reads a longer one.",
    ],
    [
      "Error parsing timestamp from 'HawkQL converts to Europe/London only between 2019-11-02T00:00:00.000000Z and 2026-12-18T00:00:00.000000Z; this query reads another time.': error parsing date",
      "HawkQL converts to Europe/London only between 2019-11-02T00:00:00.000000Z and 2026-12-18T00:00:00.000000Z; this query reads another time.",
    ],
  ] as const)("says why when Basin answers %s", ([message, reason]) =>
    Effect.gen(function* () {
      const query = answering(400, {
        success: false,
        errors: [{ code: 40_004, message: `invalid query: ${message}` }],
      });
      const failure = yield* Effect.flip(query.run("SELECT 1"));
      expect(failure).toBeInstanceOf(QueryRefused);
      expect(failure.message).toBe(reason);
    }),
  );

  it.effect.each([
    [413, "Payload Too Large"],
    [400, "The query is too long"],
    [400, "SQL statement exceeds the maximum length"],
  ] as const)("says that a query is too long: %i %s", ([status, message]) =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(
        answering(status, {
          success: false,
          errors: [{ code: 40_000, message }],
        }).run("select 1"),
      );
      expect(failure).toBeInstanceOf(QueryRefused);
      expect(failure.message).toContain("too long once compiled");
    }),
  );

  it.effect.each([
    [
      'invalid query: Schema contains duplicate unqualified field name "max(t1.timestamp)"',
      { status: 400, code: "query_unsupported" },
    ],
    [
      'Windows require unique expression names but the expression "max(t1.timestamp)" at position 0 and "max(CAST(t1.timestamp AS Date32))" at position 1 have the same name.',
      { status: 400, code: "query_unsupported" },
    ],
    [
      "invalid query: table not found",
      { status: 503, code: "clickhouse_at_capacity" },
    ],
  ] as const)(
    "says once when two columns share a name: %s",
    ([message, answer]) =>
      Effect.gen(function* () {
        const { read, sent } = answeringInTurn([
          {
            status: 400,
            body: { success: false, errors: [{ code: 40_004, message }] },
          },
          ONE_ROW,
        ]);
        const failing: Effect.Effect<QueryRows, LakeReadFailure> = read;
        const failure = yield* Effect.flip(
          Effect.catchTags(failing, SQL_ANSWERS),
        );
        expect(failure).toMatchObject(answer);
        expect(failure.detail.includes("same name inside")).toBe(
          answer.status === 400,
        );
        expect(failure.detail).not.toContain("t1");
        expect(sent.count).toBe(1);
      }),
  );

  it.effect("is unavailable when Basin fails", () =>
    Effect.gen(function* () {
      const query = answering(500, { success: false, errors: [] });
      expect(yield* Effect.flip(query.run("SELECT 1"))).toBeInstanceOf(
        QueryUnavailable,
      );
    }),
  );

  it.effect("is unavailable without a configured lake", () =>
    Effect.gen(function* () {
      const query = basinEventQuery(Option.none());
      expect(yield* Effect.flip(query.run("SELECT 1"))).toBeInstanceOf(
        QueryUnavailable,
      );
    }),
  );
});
