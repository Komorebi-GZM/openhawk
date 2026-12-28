import { beforeEach, expect, layer } from "@effect/vitest";
import type { EveryAppUser } from "@every-app/sdk/server";
import { Effect, Layer } from "effect";

import {
  DEFAULT_ISSUE_RANGE,
  issuesSince,
} from "../../client/lib/event-range.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { call, testApp } from "../testing/app.ts";
import { OWNER_KEY, query } from "../testing/dashboards.ts";
import {
  at,
  ingested,
  resetFirstRun,
  services,
  write,
} from "../testing/first-run.ts";
import { withIssueArchive } from "../testing/issue-archive.ts";
import { resetSentRows } from "../testing/projected-stream.ts";
import { listed, signedIn } from "../testing/users.ts";

beforeEach(resetFirstRun);

const ARRIVED = "2026-12-07T12:00:00.000Z";

const wakesFrom = (
  path: string,
  user: EveryAppUser | null,
  headers: Readonly<Record<string, string>> = {},
  body?: Readonly<Record<string, unknown>>,
) =>
  Effect.gen(function* read() {
    let woken = 0;
    const answer = yield* withIssueArchive(
      call(
        `/api/projects/${path}`,
        body === undefined
          ? { headers }
          : { method: "POST", headers, body: JSON.stringify(body) },
        {
          database: adminLayer,
          user,
          members: [listed("alice", "member"), listed("olive", "owner")],
          wakeFold: Effect.sync(() => {
            woken += 1;
          }),
        },
      ),
    );
    return [answer.status, woken];
  });

const ISSUES = "1/error_tracking/query/issues/";
const issuesWake = (
  asked: Readonly<Record<string, unknown>> = {},
  user: EveryAppUser | null = signedIn("alice", "member"),
  headers: Readonly<Record<string, string>> = {},
) => wakesFrom(ISSUES, user, headers, { status: "all", ...asked });

const withOwnerKey = { authorization: `Bearer ${OWNER_KEY}` };

layer(Layer.merge(services, testApp), { excludeTestServices: true })(
  "waking the fold from an empty list",
  (it) => {
    it.effect.each([
      {
        list: "1/persons/",
        narrowed: [
          "?search=ada",
          "?email=ada@example.com",
          "?distinct_id=ada",
          `?properties=${encodeURIComponent(JSON.stringify([{ key: "plan", value: "pro" }]))}`,
          "?offset=100",
        ],
        first: ingested("phc_one", "$identify", at(ARRIVED), {
          $set: { email: "grace@example.com" },
        }),
      },
    ])(
      "wakes it from $list only while a signed-in member's whole list is empty",
      ({ list, narrowed, first }) =>
        Effect.gen(function* test() {
          const alice = signedIn("alice", "member");
          expect(yield* wakesFrom(list, null)).toEqual([401, 0]);
          expect(yield* wakesFrom(list, null, withOwnerKey)).toEqual([200, 0]);
          const polled = wakesFrom(`${list}?limit=1&offset=0`, alice);
          expect([yield* polled, yield* polled]).toEqual([
            [200, 1],
            [200, 1],
          ]);
          for (const filter of narrowed) {
            expect(yield* wakesFrom(`${list}${filter}`, alice), filter).toEqual(
              [200, 0],
            );
          }
          yield* write([first]);
          expect(yield* wakesFrom(list, alice)).toEqual([200, 0]);
        }),
    );

    it.effect(
      "wakes it from the issue query only while a signed-in member's whole list is empty",
      () =>
        Effect.gen(function* test() {
          expect(yield* issuesWake({}, null)).toEqual([401, 0]);
          expect(yield* issuesWake({}, null, withOwnerKey)).toEqual([200, 0]);
          expect(yield* issuesWake()).toEqual([200, 1]);
          const page = {
            dateRange: { date_from: issuesSince(DEFAULT_ISSUE_RANGE) },
            filterTestAccounts: false,
            orderBy: "last_seen",
            limit: 1,
            offset: 0,
          };
          expect(yield* issuesWake(page)).toEqual([200, 1]);
          for (const narrowed of [
            { status: "resolved" },
            { searchQuery: "boom" },
            { offset: 100 },
            { dateRange: { date_from: "-1d" } },
            { dateRange: { date_from: "-7d", date_to: "-1d" } },
          ]) {
            expect(
              yield* issuesWake(narrowed),
              JSON.stringify(narrowed),
            ).toEqual([200, 0]);
          }
          yield* write([
            ingested("phc_one", "$exception", at(ARRIVED), {
              $exception_list: [{ type: "TypeError", value: "boom" }],
            }),
          ]);
          expect(yield* issuesWake()).toEqual([200, 0]);
        }),
    );

    it.effect(
      "leaves it alone when every issue is older than the 7 days listed",
      () =>
        Effect.gen(function* test() {
          const list = issuesWake({ limit: 1 });
          expect(yield* list).toEqual([200, 1]);
          yield* query(
            `insert into error_issues (project_id, fingerprint, first_seen, last_seen)
              values (1, 'older', now() - interval '20 days', now() - interval '8 days')`,
          );
          expect(yield* list).toEqual([200, 0]);
        }),
    );

    it.effect("wakes it from issues/exists only until there is an issue", () =>
      Effect.gen(function* test() {
        const path = "1/error_tracking/issues/exists/";
        const alice = signedIn("alice", "member");
        expect(yield* wakesFrom(path, null)).toEqual([401, 0]);
        expect(yield* wakesFrom(path, null, withOwnerKey)).toEqual([200, 0]);
        expect(yield* wakesFrom(path, alice)).toEqual([200, 1]);
        yield* query(
          `insert into error_issues (project_id, fingerprint, first_seen, last_seen)
            values (1, 'older', now() - interval '20 days', now() - interval '8 days')`,
        );
        expect(yield* wakesFrom(path, alice)).toEqual([200, 0]);
      }),
    );

    it.effect("wakes it when the only issue has lost its events", () =>
      Effect.gen(function* test() {
        yield* write([
          ingested("phc_one", "$exception", at(new Date().toISOString()), {
            $exception_list: [{ type: "TypeError", value: "boom" }],
          }),
        ]);
        resetSentRows();
        expect(yield* issuesWake()).toEqual([200, 1]);
      }),
    );
  },
);
