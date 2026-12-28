import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { onEachDatabase } from "../testing/databases.ts";
import {
  ALL_ISSUES,
  IN_UTC,
  during,
  EVENTS,
  issueEventsQuery,
  issueId,
  issuePath,
  people,
  removeAfter,
  seedIssue,
  send,
} from "../testing/visibility.ts";
import { searchIssues } from "./issue-search.ts";

const IssueEvents = Schema.Struct({
  results: Schema.Array(
    Schema.Tuple([
      Schema.Struct({ distinct_id: Schema.String }),
      Schema.Unknown,
    ]),
  ),
});

onEachDatabase("A page while a person is deleted between its queries", (it) => {
  it.effect(
    "drops an issue's title when its person is deleted before the lake read",
    () =>
      Effect.gen(function* test() {
        yield* seedIssue;
        const { answer } = yield* during(
          send(yield* issuePath, {}, yield* removeAfter("get", "user-2")),
          () => Effect.void,
        );
        expect(answer.body).toMatchObject({ description: "seen by user-3" });
      }),
  );

  it.effect(
    "runs an issue search again when a person is deleted between its reads",
    () =>
      Effect.gen(function* test() {
        yield* seedIssue;
        const { answer } = yield* during(
          searchIssues(IN_UTC, { ...ALL_ISSUES, orderBy: "occurrences" }).pipe(
            Effect.provide(yield* removeAfter("matching", "user-2")),
          ),
          () => Effect.void,
        );
        expect(answer.results).toMatchObject([
          {
            description: "seen by user-3",
            aggregations: { occurrences: 1, users: 1 },
          },
        ]);
      }),
  );

  it.effect(
    "answers an issue update without the title of a person deleted after it",
    () =>
      Effect.gen(function* test() {
        yield* seedIssue;
        const { answer } = yield* during(
          send(
            yield* issuePath,
            { method: "PATCH", body: { status: "resolved" } },
            yield* removeAfter("update", "user-2"),
          ),
          () => Effect.void,
        );
        expect(answer.body).toMatchObject({
          status: "resolved",
          description: "seen by user-3",
        });
      }),
  );

  it.effect("lists no events of a person deleted after the lake read", () =>
    Effect.gen(function* test() {
      yield* seedIssue;
      const { answer } = yield* during(
        send(EVENTS, {}, yield* removeAfter("byFingerprint", "user-2")),
        () => Effect.void,
      );
      expect(answer.status).toBe(200);
      const seen = yield* people(answer.body);
      expect(seen).toContain("user-3");
      expect(seen).not.toContain("user-2");
    }),
  );

  it.effect(
    "lists no issue events of a person deleted after the lake read",
    () =>
      Effect.gen(function* test() {
        yield* seedIssue;
        const id = yield* issueId;
        const { answer } = yield* during(
          send(
            "/query/",
            {
              method: "POST",
              body: { query: issueEventsQuery(id) },
            },
            yield* removeAfter("profilesErasedThrough", "user-2"),
          ),
          () => Effect.void,
        );
        const { results } = yield* Schema.decodeUnknownEffect(IssueEvents)(
          answer.body,
        );
        expect(results.map(([event]) => event.distinct_id)).toEqual(["user-3"]);
      }),
  );
});
