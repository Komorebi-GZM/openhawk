import { Context, Effect, Layer, Schema } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import {
  apiJson,
  capture,
  E2EProject,
  e2eProject,
  OPENHAWK_URL,
  newPage,
  waitForStream,
} from "./openhawk.ts";

const LARGEST = 60_000;
const LARGEST_LABEL = "60K";

const BAR_NAMES = new Map([
  ["$pageview", "Pageview"],
  ["$autocapture", "Autocapture"],
  ["added to cart", "added to cart"],
  ["product viewed", "product viewed"],
  ["order completed", "order completed"],
  ["coupon applied", "coupon applied"],
  ["$groupidentify", "Group identify"],
  ["$identify", "Identify"],
  ["newsletter opened", "newsletter opened"],
  ["404 viewed", "404 viewed"],
]);

const CHARTS = [
  {
    name: "Wide bar values",
    display: "ActionsBar",
    query: `select '2026-12-02' as day, ${LARGEST} as value`,
    x: "day",
  },
  {
    name: "Wide line values",
    display: "ActionsLineGraph",
    query: `select '2026-12-01' as day, ${LARGEST} as value`,
    x: "day",
  },
] as const;

const Dashboards = Schema.Struct({
  results: Schema.Array(Schema.Struct({ id: Schema.Number })),
});

class Board extends Context.Service<
  Board,
  { readonly browser: Playwright.Browser }
>()("openhawk/tests/chart-axis/Board") {}

const board = Layer.effect(
  Board,
  Effect.gen(function* seed() {
    const project = yield* E2EProject;
    for (const name of BAR_NAMES.keys()) {
      yield* capture(name, "axis-user", new Date().toISOString());
    }
    yield* waitForStream(project.id);
    const { results } = yield* apiJson("/dashboards/", Dashboards);
    const dashboard = results[0];
    if (dashboard === undefined) {
      return yield* Effect.die(new Error("the project has no dashboard"));
    }
    for (const chart of CHARTS) {
      yield* HttpClient.execute(
        HttpClientRequest.post(
          `${OPENHAWK_URL}/api/projects/${project.id}/insights`,
        ).pipe(
          HttpClientRequest.bearerToken(project.apiKey),
          HttpClientRequest.bodyJsonUnsafe({
            name: chart.name,
            dashboards: [dashboard.id],
            query: {
              kind: "DataVisualizationNode",
              source: { kind: "HogQLQuery", query: chart.query },
              display: chart.display,
              chartSettings: {
                xAxis: { column: chart.x },
                yAxis: [{ column: "value" }],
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

test.describe(() => {
  test.layer(Layer.provideMerge(board, e2eProject("e2e-chart-axis")))((it) => {
    it.effect("shows every y-axis label in full inside the chart", () =>
      Effect.gen(function* run() {
        const { browser } = yield* Board;
        const project = yield* E2EProject;
        const page = yield* newPage.pipe(
          Effect.provideService(Playwright.Browser, browser),
        );
        yield* page.goto(`${OPENHAWK_URL}/project/${project.id}`);
        yield* page.use(async (ui) =>
          Promise.all(
            CHARTS.map(async (chart) => {
              const tile = ui.getByRole("article", { name: chart.name });
              const labels = tile.locator(
                ".recharts-yAxis-tick-labels .recharts-cartesian-axis-tick-value",
              );
              await expect(
                labels.filter({ hasText: LARGEST_LABEL }),
              ).toHaveCount(1);
              const area = await tile
                .locator(".recharts-wrapper > svg")
                .boundingBox();
              const lefts = await labels.evaluateAll((nodes) =>
                nodes.map((node) => node.getBoundingClientRect().left),
              );
              expect(lefts.length).toBeGreaterThan(1);
              expect(Math.min(...lefts)).toBeGreaterThanOrEqual(
                area?.x ?? Number.POSITIVE_INFINITY,
              );
            }),
          ),
        );
      }),
    );

    it.effect("names every bar on a phone", () =>
      Effect.gen(function* run() {
        const { browser } = yield* Board;
        const project = yield* E2EProject;
        const page = yield* newPage.pipe(
          Effect.provideService(Playwright.Browser, browser),
        );
        yield* page.use(async (ui) => {
          await ui.setViewportSize({ width: 390, height: 844 });
          await ui.goto(`${OPENHAWK_URL}/project/${project.id}`);
          const labels = ui
            .getByRole("article", { name: "Top events" })
            .locator(".recharts-yAxis-tick-labels text");
          await expect(labels).toHaveCount(BAR_NAMES.size);
          expect((await labels.allTextContents()).toSorted()).toEqual(
            [...BAR_NAMES.values()].toSorted(),
          );
          const boxes = await labels.evaluateAll((nodes) =>
            nodes.map((node) => {
              const { left, top, bottom } = node.getBoundingClientRect();
              return { left, top, bottom };
            }),
          );
          for (const [at, box] of boxes.entries()) {
            const previous = boxes[at - 1];
            expect(box.left).toBeGreaterThanOrEqual(0);
            expect(box.top).toBeGreaterThanOrEqual(previous?.bottom ?? 0);
          }
        });
      }),
    );
  });
});
