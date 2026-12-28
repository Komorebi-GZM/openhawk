import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { Api, canRetry, failureText, loadFailure } from "./request.ts";
import type { Respond } from "./request.ts";
import { runSql } from "./sql.ts";
import { ORIGIN, fakeApi } from "./testing/fake-api.ts";

const person = Effect.flatMap(Api, (client) =>
  client.projects.getPerson({ params: { project_id: "7", id: "someone" } }),
);

const personEvents = Effect.flatMap(Api, (client) =>
  client.projects.listEvents({ params: { project_id: "7" }, query: {} }),
);

const failureFrom = (
  respond: Respond,
  request: Effect.Effect<unknown, unknown, Api> = person,
) =>
  Effect.gen(function* test() {
    const error = yield* Effect.flip(request);
    const failure = loadFailure(error);
    return {
      text: failureText(failure),
      retry: canRetry(failure),
      status: "status" in failure ? failure.status : undefined,
    };
  }).pipe(Effect.provide(fakeApi(ORIGIN, respond)));

const apiError = (status: number, detail: string) =>
  Response.json(
    { type: "validation_error", code: "invalid", detail, attr: null },
    { status },
  );

const refused = (status: number, code: string, detail: string) =>
  failureFrom(
    async () =>
      Response.json(
        { type: "server_error", code, detail, attr: null },
        { status },
      ),
    personEvents,
  );

describe("load failure messages", () => {
  it.effect(
    "ask to try again later when the server fails with a page that is not OpenHawk's",
    () =>
      Effect.gen(function* test() {
        expect(
          yield* failureFrom(
            async () =>
              new Response("<html>Bad gateway</html>", {
                status: 502,
                headers: { "content-type": "text/html" },
              }),
          ),
        ).toEqual({
          text: "OpenHawk couldn't reach its database. Try again in a moment.",
          retry: true,
          status: 502,
        });
      }),
  );

  it.effect("keep internal detail out of a server failure", () =>
    Effect.gen(function* test() {
      const shown = yield* failureFrom(async () =>
        Response.json(
          {
            type: "server_error",
            code: "error",
            detail: "Basin query failed",
            attr: null,
          },
          { status: 500 },
        ),
      );
      expect(shown).toEqual({
        text: "OpenHawk couldn't reach its database. Try again in a moment.",
        retry: true,
        status: 500,
      });
    }),
  );

  it.effect("offer a shorter date range when a read was refused", () =>
    Effect.gen(function* test() {
      expect(
        yield* refused(400, "too_much_data", "Choose a shorter date range."),
      ).toEqual({
        text: "Choose a shorter date range.",
        retry: false,
        status: 400,
      });
      expect(
        yield* refused(
          503,
          "read_unprocessable",
          "Choose a shorter date range, or try again in a moment.",
        ),
      ).toEqual({
        text: "Choose a shorter date range, or try again in a moment.",
        retry: true,
        status: 503,
      });
    }),
  );

  it.effect("say that a query ran out of time and how to shorten it", () =>
    Effect.gen(function* test() {
      const detail =
        "The query took longer than 60 seconds. Narrow the time range or aggregate more.";
      expect(
        yield* failureFrom(
          async () =>
            Response.json(
              {
                type: "server_error",
                code: "query_timeout",
                detail,
                attr: "query",
              },
              { status: 504 },
            ),
          runSql(7, "select 1"),
        ),
      ).toEqual({ text: detail, retry: true, status: 504 });
    }),
  );

  it.effect("offer no retry for a missing item", () =>
    Effect.gen(function* test() {
      expect(
        yield* failureFrom(async () => apiError(404, "Not found.")),
      ).toEqual({
        text: "This item doesn't exist. Check the link.",
        retry: false,
        status: 404,
      });
    }),
  );

  it.effect(
    "show OpenHawk's own reason for a refused request, with no retry",
    () =>
      Effect.gen(function* test() {
        expect(
          yield* failureFrom(async () =>
            apiError(400, "Your query has a typo."),
          ),
        ).toEqual({
          text: "Your query has a typo.",
          retry: false,
          status: 400,
        });
      }),
  );

  it.effect(
    "ask to check the connection when the request never reaches a server",
    () =>
      Effect.gen(function* test() {
        expect(
          yield* failureFrom(async () => {
            throw new TypeError("Failed to fetch");
          }),
        ).toEqual({
          text: "OpenHawk couldn't be reached. Check your connection and try again.",
          retry: true,
          status: undefined,
        });
      }),
  );
});
