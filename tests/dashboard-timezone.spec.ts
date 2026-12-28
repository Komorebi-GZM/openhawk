import { Context, Effect, Layer, Schema } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import {
  capture,
  E2EProject,
  e2eProject,
  OPENHAWK_URL,
  newPage,
  waitForStream,
} from "./openhawk.ts";

const QUERY_PATH = /\/api\/projects\/\d+\/query$/u;

const PerDay = Schema.Struct({
  results: Schema.Tuple([
    Schema.Struct({
      data: Schema.Array(Schema.Finite),
      days: Schema.Array(Schema.String),
    }),
  ]),
});
const decodePerDay = Schema.decodeUnknownSync(PerDay);

class Board extends Context.Service<
  Board,
  { readonly browser: Playwright.Browser; readonly at: Date }
>()("openhawk/tests/dashboard-timezone/Board") {}

const board = Layer.effect(
  Board,
  Effect.gen(function* seed() {
    const project = yield* E2EProject;
    const at = new Date();
    yield* capture("$pageview", "zoned-user", at.toISOString());
    yield* waitForStream(project.id);
    const playwright = yield* Playwright.Playwright;
    return { at, browser: yield* playwright.launchScoped(chromium) };
  }),
).pipe(Layer.provide(Playwright.layer));

const setTimezone = (timezone: string) =>
  Effect.gen(function* patch() {
    const project = yield* E2EProject;
    yield* HttpClient.execute(
      HttpClientRequest.patch(
        `${OPENHAWK_URL}/api/projects/${project.id}/`,
      ).pipe(
        HttpClientRequest.bearerToken(project.apiKey),
        HttpClientRequest.bodyJsonUnsafe({ timezone }),
      ),
    ).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
    );
  });

const opened = Effect.gen(function* open() {
  const { browser } = yield* Board;
  const project = yield* E2EProject;
  const page = yield* newPage.pipe(
    Effect.provideService(Playwright.Browser, browser),
  );
  return { page, home: `${OPENHAWK_URL}/project/${project.id}` };
});

test.describe(() => {
  test.layer(Layer.provideMerge(board, e2eProject("e2e-dashboard-timezone")))(
    (it) => {
      it.effect("draws a chart's days in the project's timezone", () =>
        Effect.gen(function* run() {
          const { at } = yield* Board;
          const { page, home } = yield* opened;
          for (const timezone of ["Pacific/Kiritimati", "Pacific/Niue"]) {
            yield* setTimezone(timezone);
            const answer = yield* page.use(async (ui) => {
              const answered = ui.waitForResponse(
                (response) =>
                  QUERY_PATH.test(response.url()) &&
                  (response.request().postData() ?? "").includes(
                    "ActionsLineGraph",
                  ),
              );
              await ui.goto(home);
              const body: unknown = await (await answered).json();
              return body;
            });
            const [{ data, days }] = decodePerDay(answer).results;
            expect(
              days.filter((_day, index) => data[index] !== 0),
              timezone,
            ).toEqual([at.toLocaleDateString("en-CA", { timeZone: timezone })]);
          }
        }),
      );
    },
  );
});
