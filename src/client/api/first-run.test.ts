import { expect, it } from "@effect/vitest";
import { Arbitrary, Cause, Clock, Effect, Exit, Fiber, Schema } from "effect";
import { constVoid } from "effect/Function";
import { TestClock } from "effect/testing";

import { IssuesResult } from "@/server/api/issue-query-schemas";
import { ProjectDetail } from "@/server/api/project-schemas";

import {
  checkTestError,
  sendTestError,
  TestErrorUnconfirmed,
} from "./first-run.ts";
import { ORIGIN, fakeApi } from "./testing/fake-api.ts";

type Answer = "outage" | "broken" | readonly string[];

const outage = "outage";
const broken = "broken";
const pending: Answer = ["TypeError"];
const confirmed: Answer = ["TypeError", "OpenHawkTestError"];

const SEND_CHECKS = 11;

const sampled = <Type, Encoded>(schema: Schema.Codec<Type, Encoded>) =>
  Arbitrary.sampleEffect(Arbitrary.schema(schema), { count: 1, seed: 7 }).pipe(
    Effect.flatMap(([value]) => Effect.fromNullishOr(value)),
    Effect.flatMap(Schema.encodeEffect(schema)),
  );

const fakeFirstRun = (answer: (check: number) => Answer, upload: number) =>
  Effect.map(
    Effect.all([
      sampled(ProjectDetail),
      sampled(IssuesResult.fields.results.value),
    ]),
    ([project, issue]) => {
      const found = { hasMore: false, limit: 100, offset: 0 };
      const named = (name: string) => ({ ...issue, name });
      const checks: URL[] = [];
      const posts: string[] = [];
      const postTypes: (string | null)[] = [];
      const projectReads: URL[] = [];
      const layer = fakeApi(ORIGIN, async (request) => {
        const url = new URL(request.url);
        if (url.pathname.endsWith("/error_tracking/query/issues")) {
          checks.push(url);
          const value = answer(checks.length);
          if (value === outage) {
            return new Response(null, { status: 503 });
          }
          return Response.json(
            value === broken
              ? {}
              : { ...found, results: value.map((name) => named(name)) },
          );
        }
        if (request.method === "POST") {
          postTypes.push(request.headers.get("content-type"));
          posts.push(await request.text());
          return new Response(null, { status: upload });
        }
        projectReads.push(url);
        return Response.json(project);
      });
      return { checks, posts, postTypes, projectReads, layer };
    },
  );

const timed = <Value, Failure, Requires>(
  effect: Effect.Effect<Value, Failure, Requires>,
) => Effect.forkChild(Effect.zip(Effect.exit(effect), Clock.currentTimeMillis));

it.effect.each([
  ["confirmed", confirmed, confirmed, 1, "confirmed"],
  ["pending", pending, pending, SEND_CHECKS, "pending"],
  ["outage", outage, outage, SEND_CHECKS, "unavailable"],
  ["recovered", outage, confirmed, 2, "confirmed"],
  ["late-outage", pending, outage, SEND_CHECKS, "unavailable"],
  ["late-pending", outage, pending, SEND_CHECKS, "pending"],
  ["too-late", outage, confirmed, SEND_CHECKS + 1, "unavailable"],
  ["broken", broken, broken, SEND_CHECKS, "unavailable"],
] as const)(
  "looks for the test error among the issues on %s",
  ([, first, last, change, outcome]) =>
    Effect.gen(function* test() {
      const server = yield* fakeFirstRun((check) => {
        if (check > SEND_CHECKS) {
          return confirmed;
        }
        return check < change ? first : last;
      }, 200);
      const sending = yield* timed(
        sendTestError(7, constVoid).pipe(Effect.provide(server.layer)),
      );
      yield* TestClock.adjust("4 minutes");
      const [exit] = yield* Fiber.join(sending);
      expect(server.checks).toHaveLength(Math.min(SEND_CHECKS, change));
      if (outcome === "confirmed") {
        expect(Exit.isSuccess(exit)).toBe(true);
      } else {
        const result = Exit.isFailure(exit)
          ? Cause.squash(exit.cause)
          : undefined;
        if (!(result instanceof TestErrorUnconfirmed)) {
          throw new Error("Missing receipt");
        }
        expect(result.message).toMatch(
          outcome === "pending" ? /hasn't arrived yet/u : /couldn't verify/u,
        );
        expect(result).toMatchObject({ reason: outcome });
        expect(result.message).not.toMatch(/token/iu);
        yield* checkTestError(7).pipe(Effect.provide(server.layer));
        expect(server.checks).toHaveLength(SEND_CHECKS + 1);
      }
      for (const check of server.checks) {
        expect(check.pathname).toBe(
          "/api/projects/7/error_tracking/query/issues",
        );
      }
      expect(server.posts).toHaveLength(1);
      expect(server.posts[0]).toContain("OpenHawkTestError");
      expect(server.postTypes).toEqual(["text/plain"]);
      expect(server.projectReads).toHaveLength(1);
      expect(server.projectReads[0]?.pathname).toBe("/api/projects/7");
    }),
);

it.effect("keeps an upload refusal separate from a failed check", () =>
  Effect.gen(function* test() {
    const server = yield* fakeFirstRun(() => pending, 403);
    let sent = 0;
    const exit = yield* sendTestError(7, () => {
      sent += 1;
    }).pipe(Effect.provide(server.layer), Effect.exit);
    const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("refused with status 403");
    expect(server.checks).toHaveLength(0);
    expect(sent).toBe(0);
  }),
);

it.effect(
  "reports the send before waiting, and backs off for about 3 minutes",
  () =>
    Effect.gen(function* test() {
      const server = yield* fakeFirstRun(() => pending, 200);
      const sent: number[] = [];
      const started = yield* Clock.currentTimeMillis;
      const sending = yield* timed(
        sendTestError(7, () => {
          sent.push(server.checks.length);
        }).pipe(Effect.provide(server.layer)),
      );
      yield* TestClock.adjust(0);
      expect(sent).toEqual([0]);
      yield* TestClock.adjust(170_000);
      expect(server.checks).toHaveLength(SEND_CHECKS - 1);
      yield* TestClock.adjust("1 minute");
      const [exit, finished] = yield* Fiber.join(sending);
      expect(
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined,
      ).toBeInstanceOf(TestErrorUnconfirmed);
      expect(finished - started).toBe(180_000);
      expect(server.checks).toHaveLength(SEND_CHECKS);
    }),
);

it.effect("re-checks a sent test error quickly", () =>
  Effect.gen(function* test() {
    const server = yield* fakeFirstRun(() => pending, 200);
    const started = yield* Clock.currentTimeMillis;
    const checking = yield* timed(
      checkTestError(7).pipe(Effect.provide(server.layer)),
    );
    yield* TestClock.adjust("1 minute");
    const [exit, finished] = yield* Fiber.join(checking);
    expect(
      Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined,
    ).toMatchObject({ reason: "pending" });
    expect(finished - started).toBe(9000);
    expect(server.checks).toHaveLength(10);
  }),
);
