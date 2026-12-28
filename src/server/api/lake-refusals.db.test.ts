import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { R2_SQL } from "../hawkql/engines/r2-sql.ts";
import type { QueryFailure } from "../storage/event-query.ts";
import {
  EventQuery,
  QueryRefused,
  QueryResultTooLarge,
  QueryUnavailable,
  QueryUnprocessable,
} from "../storage/event-query.ts";
import { onEachDatabase, portableSql } from "../testing/databases.ts";
import { logged } from "../testing/logs.ts";
import {
  ALL_ISSUES,
  IN_UTC,
  issueEventsQuery,
  issueId,
  untitledIssuePath,
  seedIssue,
  send,
} from "../testing/visibility.ts";
import {
  issueDetail,
  sampleIssueEvents,
  searchIssues,
} from "./issue-search.ts";

const REFUSED = {
  tooMuchData: new QueryRefused({ message: "over budget", tooMuchData: true }),
  refused: new QueryRefused({ message: "no such function" }),
  unprocessable: new QueryUnprocessable({ cause: "60104" }),
  unavailable: new QueryUnavailable({ cause: "down" }),
};
const FAILURES = {
  ...REFUSED,
  tooLarge: new QueryResultTooLarge({ limit: 1000 }),
};

const TOO_LARGE = {
  type: "validation_error",
  code: "result_too_large",
  detail:
    "The query result is larger than 1000 bytes. Aggregate, select fewer columns, or add a LIMIT.",
  attr: "query",
};
const DOWN = {
  type: "server_error",
  code: "clickhouse_at_capacity",
  detail: "Basin query failed",
  attr: null,
};
const STORED = {
  tooMuchData: {
    status: 400,
    body: {
      type: "validation_error",
      code: "too_much_data",
      detail: "This covers too much data to read. Choose a shorter date range.",
      attr: null,
    },
  },
  refused: { status: 503, body: DOWN },
  unprocessable: {
    status: 503,
    body: {
      type: "server_error",
      code: "read_unprocessable",
      detail:
        "This couldn't be loaded. Choose a shorter date range, or try again in a moment.",
      attr: null,
    },
  },
  unavailable: { status: 503, body: DOWN },
};
const PAGES = Object.fromEntries(
  Object.entries(STORED).map(([name, answer]) => [
    name,
    answer.status === 503 ? { ...answer, retryAfter: "5" } : answer,
  ]),
);
const unsupported = (detail: string) => ({
  type: "validation_error",
  code: "query_unsupported",
  detail,
  attr: "query",
});
const SQL = {
  tooMuchData: { status: 400, body: unsupported("over budget") },
  refused: { status: 400, body: unsupported("no such function") },
  tooLarge: { status: 422, body: TOO_LARGE },
  unprocessable: { status: 503, body: DOWN },
  unavailable: { status: 503, body: DOWN },
};

const failing = <Value, Failure, Requirements>(
  read: Effect.Effect<Value, Failure, Requirements>,
  failure: QueryFailure,
  fails: (sql: string) => boolean = () => true,
) =>
  Effect.gen(function* () {
    const reads = { total: 0 };
    const answer = yield* Effect.provideService(
      read,
      EventQuery,
      EventQuery.of({
        engine: R2_SQL,
        run: (sql) =>
          Effect.suspend(() => {
            reads.total += 1;
            return fails(sql)
              ? Effect.fail(failure)
              : Effect.succeed({ columns: [], types: [], rows: [] });
          }),
      }),
    );
    return { answer, reads: reads.total };
  });

const answersOf = <Value, Failure, Requirements>(
  read: Effect.Effect<Value, Failure, Requirements>,
  shown: (answer: Value) => unknown,
  failures: Readonly<Record<string, QueryFailure>> = FAILURES,
) =>
  Effect.gen(function* () {
    const answers: Record<string, unknown> = {};
    for (const [name, failure] of Object.entries(failures)) {
      answers[name] = shown((yield* failing(read, failure)).answer);
    }
    return answers;
  });

const asked = (query: object) =>
  send("/query/", { method: "POST", body: { query } });

const PAGEVIEW = encodeURIComponent(
  JSON.stringify([{ id: "$pageview", type: "events", name: "$pageview" }]),
);

onEachDatabase("A lake read that fails", (it) => {
  it.effect("is answered the same way by every page of stored events", () =>
    Effect.gen(function* test() {
      yield* seedIssue;
      yield* portableSql(
        "update projects set event_retention_days = 20 where id = 1",
      );
      const issue = yield* untitledIssuePath;
      const id = yield* issueId;
      const trend = {
        kind: "TrendsQuery",
        series: [{ kind: "EventsNode", event: null }],
        dateRange: { date_from: "-30d", explicitDate: true },
        interval: "day",
        modifiers: { convertToProjectTimezone: false },
        trendsFilter: { display: "ActionsLineGraph" },
      };
      for (const [name, read] of Object.entries({
        events: send("/events/?limit=1"),
        trend: asked(trend),
        issues: send("/error_tracking/query/issues/", {
          method: "POST",
          body: { dateRange: { date_from: "all" }, orderBy: "last_seen" },
        }),
        issue: send("/error_tracking/query/issue/", {
          method: "POST",
          body: { issueId: id, dateRange: { date_from: "all" } },
        }),
        untitled: send(issue),
        issueEvents: asked(issueEventsQuery(id)),
        recordings: send(`/session_recordings/?events=${PAGEVIEW}`),
      })) {
        const answers = yield* answersOf(
          read,
          ({ status, body, headers }) => ({
            status,
            body,
            retryAfter: headers["retry-after"],
          }),
          REFUSED,
        );
        expect([name, answers]).toEqual([
          name,
          name === "untitled" ? STORED : PAGES,
        ]);
      }
    }),
  );

  it.effect("is answered the same way by the error tracking tools", () =>
    Effect.gen(function* test() {
      yield* seedIssue;
      const id = yield* issueId;
      const dateRange = { date_from: "all" };
      const reads = {
        search: Effect.asVoid(searchIssues(IN_UTC, ALL_ISSUES)),
        detail: Effect.asVoid(issueDetail(IN_UTC, id, dateRange)),
        events: Effect.asVoid(
          sampleIssueEvents(IN_UTC, id, {
            dateRange,
            limit: 1,
            offset: 0,
            orderDirection: "DESC",
            include: [],
            onlyAppFrames: false,
          }),
        ),
      };
      const codes = Object.fromEntries(
        Object.entries({
          ...STORED,
          tooLarge: { status: 422, body: TOO_LARGE },
        }).map(([name, { status, body }]) => [
          name,
          { status, code: body.code, detail: body.detail },
        ]),
      );
      for (const [name, read] of Object.entries(reads)) {
        const answers = yield* answersOf(
          Effect.flip(read),
          (failure) => failure,
        );
        expect(answers, name).toMatchObject(codes);
      }
    }),
  );

  it.effect(
    "doesn't happen to the issue list over a large range, where R2 SQL refuses two count(DISTINCT)s in one GROUP BY",
    () =>
      Effect.gen(function* test() {
        yield* seedIssue;
        for (const orderBy of ["last_seen", "occurrences"] as const) {
          const { reads } = yield* failing(
            searchIssues(IN_UTC, { ...ALL_ISSUES, orderBy }),
            FAILURES.tooMuchData,
            (sql) => (sql.match(/count\(distinct/giu)?.length ?? 0) > 1,
          );
          expect(reads).toBeGreaterThan(0);
        }
      }),
  );

  it.effect("tells a SQL query why it was refused", () =>
    Effect.gen(function* test() {
      yield* seedIssue;
      const query = send("/query/", {
        method: "POST",
        body: {
          query: { kind: "HogQLQuery", query: "select count() from events" },
        },
      });
      expect(
        yield* answersOf(query, ({ status, body }) => ({ status, body })),
      ).toEqual(SQL);
    }),
  );

  it.effect(
    "logs our own compiler bug and answers 500 without quoting it",
    () =>
      logged((lines) =>
        Effect.gen(function* test() {
          yield* seedIssue;
          const { status, body } = yield* send("/query/", {
            method: "POST",
            body: {
              query: {
                kind: "HogQLQuery",
                query:
                  "select count() from events where event = 'alice@shop.test'",
              },
            },
          }).pipe(
            Effect.provideService(
              EventQuery,
              EventQuery.of({
                engine: { ...R2_SQL, functions: new Map() },
                run: () => Effect.die("the query never compiles"),
              }),
            ),
          );
          expect({ status, body }).toEqual({
            status: 500,
            body: {
              type: "server_error",
              code: "error",
              detail: "A server error occurred.",
              attr: null,
            },
          });
          const errors = lines.filter((line) => line.includes("server_error"));
          expect(errors).toHaveLength(1);
          expect(errors[0]).toContain('"error":"refusing to print a function"');
          expect(errors[0]).not.toContain("alice@shop.test");
        }),
      ),
  );

  it.effect("is read again only when an events page is too large", () =>
    Effect.gen(function* test() {
      yield* seedIssue;
      const page = send("/events/?limit=4");
      const smaller = yield* failing(
        page,
        FAILURES.tooLarge,
        (sql) => !sql.includes("LIMIT 3 "),
      );
      expect([smaller.answer.status, smaller.reads]).toEqual([200, 2]);
      expect((yield* failing(page, FAILURES.unavailable)).reads).toBe(1);
      expect((yield* failing(page, FAILURES.tooMuchData)).reads).toBe(1);
    }),
  );
});
