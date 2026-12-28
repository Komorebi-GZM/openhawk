import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { capturedErrors } from "../testing/captured-errors.ts";
import { onEachDatabase } from "../testing/databases.ts";

const decodePage = Schema.decodeUnknownEffect(
  Schema.Struct({
    hasMore: Schema.Boolean,
    nextCursor: Schema.NullOr(Schema.String),
    results: Schema.Array(
      Schema.Array(
        Schema.Struct({ uuid: Schema.String, timestamp: Schema.String }),
      ),
    ),
  }),
);

const listOf = (issueId: string, source: object) => ({
  query: {
    kind: "ErrorTrackingIssueEventsQuery",
    issueId,
    onlyWithRecording: false,
    tags: { productKey: "error_tracking" },
    source: {
      kind: "EventsQuery",
      event: "$exception",
      where: [`issue_id = toUUID('${issueId}')`],
      properties: [],
      filterTestAccounts: false,
      after: "-7d",
      tags: { productKey: "error_tracking" },
      ...source,
    },
  },
});

onEachDatabase("The list of an issue's events", (it) => {
  it.effect("answers the query of PostHog's issue page", () =>
    Effect.gen(function* () {
      const { ask, capture, search, send } = yield* capturedErrors();
      yield* capture({
        $exception_list: [{ type: "Error", value: "boom" }],
      });
      yield* send({
        event: "$identify",
        properties: { $set: { email: "ann@shop.test" } },
      });
      const id = (yield* search())[0]?.id ?? "";
      const select = ["*", "timestamp", "person"];
      expect(yield* ask("query/", listOf(id, { select }))).toMatchObject({
        status: 200,
        body: {
          columns: select,
          results: [
            [
              { event: "$exception", distinct_id: "ann" },
              expect.stringMatching(/^\d{4}-\d\d-\d\dT/u),
              { distinct_id: "ann", properties: { email: "ann@shop.test" } },
            ],
          ],
        },
      });
    }),
  );

  it.effect("refuses to repeat a column many times", () =>
    Effect.gen(function* () {
      const { ask, capture, search } = yield* capturedErrors();
      yield* capture({
        $exception_list: [{ type: "Error", value: "boom" }],
      });
      const id = (yield* search())[0]?.id ?? "";
      const select = Array.from({ length: 1000 }, () => "*");
      expect(yield* ask("query/", listOf(id, { select }))).toMatchObject({
        status: 400,
      });
    }),
  );

  it.effect("continues from the cursor of the page before", () =>
    Effect.gen(function* () {
      const { ask, search, send } = yield* capturedErrors();
      const older = new Date(Date.now() - 120_000).toISOString();
      const tied = new Date(Date.now() - 60_000).toISOString();
      yield* send(
        ...[older, tied, tied, tied].map((timestamp) => ({
          timestamp,
          properties: { $exception_list: [{ type: "Error", value: "boom" }] },
        })),
      );
      const id = (yield* search())[0]?.id ?? "";
      const page = (source: object) =>
        Effect.flatMap(
          ask("query/", listOf(id, { select: ["*"], limit: 1, ...source })),
          ({ body }) => decodePage(body),
        );
      const pages = [yield* page({})];
      while (pages.length < 4) {
        pages.push(yield* page({ before: pages.at(-1)?.nextCursor }));
      }
      const events = pages.flatMap(({ results }) => results.flat());
      expect(new Set(events.map(({ uuid }) => uuid)).size).toBe(4);
      expect(events.map(({ timestamp }) => Date.parse(timestamp))).toEqual(
        [tied, tied, tied, older].map((time) => Date.parse(time)),
      );
      expect(pages.map(({ hasMore }) => hasMore)).toEqual([
        true,
        true,
        true,
        false,
      ]);
      expect(pages.at(-1)?.nextCursor).toBeNull();
      expect(
        yield* ask(
          "query/",
          listOf(id, { select: ["*"], before: `${tied}|last` }),
        ),
      ).toMatchObject({ status: 400, body: { attr: "before" } });
    }),
  );
});
