import { Context, Effect, Layer, Schema } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { dateRange } from "./date-range.ts";
import {
  apiJson,
  capture,
  E2EProject,
  e2eProject,
  OPENHAWK_URL,
  newPage,
  waitForStream,
} from "./openhawk.ts";

const LONG_TITLE = "ActiveRecord::ConnectionTimeoutError";
const SHORT_TITLE = "PaymentDeclinedError";

const Dashboards = Schema.Struct({
  results: Schema.Array(Schema.Struct({ id: Schema.Number })),
});

class Board extends Context.Service<
  Board,
  { readonly browser: Playwright.Browser }
>()("openhawk/tests/dashboard-layout/Board") {}

const board = Layer.effect(
  Board,
  Effect.gen(function* seed() {
    const project = yield* E2EProject;
    yield* capture("$pageview", "layout-user", new Date().toISOString());
    yield* waitForStream(project.id);
    const { results } = yield* apiJson("/dashboards/", Dashboards);
    const dashboard = results[0];
    if (dashboard === undefined) {
      return yield* Effect.die(new Error("the project has no dashboard"));
    }
    for (const title of [LONG_TITLE, SHORT_TITLE]) {
      yield* HttpClient.execute(
        HttpClientRequest.post(
          `${OPENHAWK_URL}/api/projects/${project.id}/insights`,
        ).pipe(
          HttpClientRequest.bearerToken(project.apiKey),
          HttpClientRequest.bodyJsonUnsafe({
            name: title,
            dashboards: [dashboard.id],
            query: {
              kind: "DataVisualizationNode",
              source: {
                kind: "HawkQLQuery",
                query: `select '${title}' as issue, 12 as events, 3 as people`,
              },
            },
          }),
        ),
      ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    }
    const playwright = yield* Playwright.Playwright;
    return { browser: yield* playwright.launchScoped(chromium) };
  }),
).pipe(Layer.provide(Playwright.layer));

const openBoard = Effect.gen(function* open() {
  const { browser } = yield* Board;
  const project = yield* E2EProject;
  const page = yield* newPage.pipe(
    Effect.provideService(Playwright.Browser, browser),
  );
  return { page, home: `${OPENHAWK_URL}/project/${project.id}` };
});

test.describe(() => {
  test.layer(Layer.provideMerge(board, e2eProject("e2e-dashboard-layout")))(
    (it) => {
      for (const [width, title] of [
        [390, SHORT_TITLE],
        [1280, LONG_TITLE],
        [1920, LONG_TITLE],
      ] as const) {
        it.effect(`shows a table's title in full at ${width}px`, () =>
          Effect.gen(function* run() {
            const { page, home } = yield* openBoard;
            yield* page.goto(home);
            yield* page.use(async (ui) => {
              await ui.setViewportSize({ width, height: 800 });
              const cell = ui
                .getByRole("article", { name: title })
                .getByRole("cell", { name: title });
              await expect(cell).toBeVisible();
              const hidden = await cell.evaluate(
                (node) => node.scrollWidth - node.clientWidth,
              );
              expect(hidden).toBe(0);
            });
          }),
        );
      }

      it.effect("keeps the date range as tall as the button beside it", () =>
        Effect.gen(function* run() {
          const { page, home } = yield* openBoard;
          yield* page.goto(home);
          yield* page.use(async (ui) => {
            const range = dateRange(ui);
            await expect(range).toBeVisible();
            const add = ui.getByRole("button", { name: "Add chart" });
            expect((await range.boundingBox())?.height).toBe(
              (await add.boundingBox())?.height,
            );
          });
        }),
      );

      it.effect("shows only the first name of the signed-in member", () =>
        Effect.gen(function* run() {
          const { page, home } = yield* openBoard;
          yield* page.use(async (ui) => {
            await ui.route("**/api/users/@me*", async (route) => {
              const response = await route.fetch();
              const body = await response.text();
              await route.fulfill({
                response,
                body: body
                  .replace(
                    /"email":"[^"]*"/u,
                    '"email":"alex.rivera@example.com"',
                  )
                  .replace(
                    /"first_name":"[^"]*"/u,
                    '"first_name":"Alex Rivera"',
                  ),
              });
            });
            await ui.goto(home);
            const account = ui
              .getByRole("listitem")
              .filter({ hasText: /^Alex$/u });
            await expect(account).toBeVisible();
            expect(await ui.locator("body").innerHTML()).not.toMatch(
              /<[^>]*rivera|>[^<]*rivera/iu,
            );
          });
        }),
      );
    },
  );
});
