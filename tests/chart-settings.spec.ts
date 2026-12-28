import { Context, Effect, Layer, Schema } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import {
  capture,
  E2EProject,
  e2eProject,
  newPage,
  OPENHAWK_URL,
  waitForStream,
} from "./openhawk.ts";

const MIXED = "Orders and rate";
const MAP = "Visitors by country";
const WITH_ZEROS = "Orders on a logarithmic axis";
const WITH_GOALS = "Orders between two goals";
const DAY_MS = 86_400_000;

const Created = Schema.Struct({ id: Schema.Number });

class Board extends Context.Service<
  Board,
  { readonly browser: Playwright.Browser; readonly charts: number }
>()("openhawk/tests/chart-settings/Board") {}

const post = (path: string, body: unknown) =>
  Effect.gen(function* send() {
    const project = yield* E2EProject;
    const response = yield* HttpClient.execute(
      HttpClientRequest.post(
        `${OPENHAWK_URL}/api/projects/${project.id}${path}`,
      ).pipe(
        HttpClientRequest.bearerToken(project.apiKey),
        HttpClientRequest.bodyJsonUnsafe(body),
      ),
    ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    return yield* HttpClientResponse.schemaBodyJson(Created)(response);
  });

const sqlChart = (query: string, display: string, chartSettings: object) => ({
  kind: "DataVisualizationNode",
  source: { kind: "HawkQLQuery", query },
  display,
  chartSettings,
});

const board = Layer.effect(
  Board,
  Effect.gen(function* seed() {
    const project = yield* E2EProject;
    const now = Date.now();
    for (const at of [now, now - DAY_MS]) {
      yield* capture("order", "settings-user", new Date(at).toISOString());
    }
    for (const buyer of ["a", "b", "c", "d", "e"]) {
      yield* capture("cart", buyer, new Date(now).toISOString());
    }
    yield* waitForStream(project.id);
    const charts = yield* post("/dashboards/", { name: "Settings" });
    yield* post("/insights", {
      name: MIXED,
      dashboards: [charts.id],
      query: sqlChart(
        "select toDate(timestamp) as day, count() as orders, count() / 24 as rate from events group by day order by day",
        "ActionsBar",
        {
          xAxis: { column: "day" },
          yAxis: [
            { column: "orders", settings: { display: { label: "Orders" } } },
            {
              column: "rate",
              settings: {
                display: { displayType: "line", yAxisPosition: "right" },
                formatting: { suffix: "/h" },
              },
            },
          ],
          goalLines: [{ label: "Target", value: 2 }],
          showLegend: true,
        },
      ),
    });
    yield* post("/insights", {
      name: MAP,
      dashboards: [charts.id],
      query: sqlChart("select 1", "WorldMap", {}),
    });
    for (const [name, goals] of [
      [WITH_ZEROS, []],
      [WITH_GOALS, [0.2, 5000, 0]],
    ] as const) {
      yield* post("/insights", {
        name,
        dashboards: [charts.id],
        query: sqlChart(
          "select distinct_id as buyer, multiIf(buyer = 'a', 500, buyer = 'c', 20, buyer = 'd', 5, 0) as n from events where event = 'cart' order by buyer",
          "ActionsLineGraph",
          {
            xAxis: { column: "buyer" },
            yAxis: [{ column: "n" }],
            leftYAxisSettings: { scale: "logarithmic" },
            goalLines: goals.map((value) => ({
              label: `Goal ${value}`,
              value,
            })),
          },
        ),
      });
    }
    const playwright = yield* Playwright.Playwright;
    return {
      browser: yield* playwright.launchScoped(chromium),
      charts: charts.id,
    };
  }),
).pipe(Layer.provide(Playwright.layer));

const openBoard = Effect.gen(function* open() {
  const { browser, charts } = yield* Board;
  const project = yield* E2EProject;
  const page = yield* newPage.pipe(
    Effect.provideService(Playwright.Browser, browser),
  );
  yield* page.goto(`${OPENHAWK_URL}/project/${project.id}?dashboard=${charts}`);
  return page;
});

test.describe(() => {
  test.layer(Layer.provideMerge(board, e2eProject("e2e-chart-settings")))(
    (it) => {
      it.effect("draws a chart's own axes, goal line and legend", () =>
        Effect.gen(function* run() {
          const page = yield* openBoard;
          yield* page.use(async (ui) => {
            const tile = ui.getByRole("article", { name: MIXED });
            await expect(tile.locator(".recharts-bar-rectangle")).toHaveCount(
              2,
            );
            await expect(tile.locator(".recharts-line-curve")).toHaveCount(1);
            await expect(tile.getByText("Target")).toBeVisible();
            await expect(
              tile.getByRole("list", { name: "Legend" }).getByRole("listitem"),
            ).toHaveText(["Orders", "rate"]);
            const ticks = await tile
              .locator(
                ".recharts-yAxis-tick-labels .recharts-cartesian-axis-tick-value",
              )
              .allTextContents();
            expect(ticks.some((tick) => tick.endsWith("/h"))).toBe(true);
          });
        }),
      );

      it.effect("leaves zeros out of a logarithmic axis", () =>
        Effect.gen(function* run() {
          const page = yield* openBoard;
          yield* page.use(async (ui) => {
            const tile = ui.getByRole("article", { name: WITH_ZEROS });
            await expect(
              tile.locator(
                ".recharts-yAxis-tick-labels .recharts-cartesian-axis-tick-value",
              ),
            ).toContainText(["1", "10", "100"]);
            await expect(tile.locator(".recharts-line-dot")).toHaveCount(1);
            await expect(tile.locator(".recharts-line-curve")).toHaveAttribute(
              "d",
              /^M[^A-Z]+ZM[^A-Z]+L[^A-Z]+$/u,
            );
          });
        }),
      );

      it.effect("fits its goal lines on a logarithmic axis", () =>
        Effect.gen(function* run() {
          const page = yield* openBoard;
          yield* page.use(async (ui) => {
            const tile = ui.getByRole("article", { name: WITH_GOALS });
            const heights = (lines: string) =>
              tile
                .locator(lines)
                .evaluateAll((found) =>
                  found.map((line) => Number(line.getAttribute("y1"))),
                );
            await expect(tile.locator(".recharts-line-dot")).toHaveCount(1);
            const grid = await heights(
              ".recharts-cartesian-grid-horizontal line",
            );
            const goals = await heights(".recharts-reference-line line");
            const inside = goals.filter(
              (height) =>
                height >= Math.min(...grid) && height <= Math.max(...grid),
            );
            expect(inside).toHaveLength(2);
          });
        }),
      );

      it.effect("names a chart type it can't draw", () =>
        Effect.gen(function* run() {
          const page = yield* openBoard;
          yield* page.use(async (ui) => {
            await expect(ui.getByRole("article", { name: MAP })).toContainText(
              "OpenHawk doesn't support this type of chart (WorldMap). It's saved unchanged.",
            );
          });
        }),
      );
    },
  );
});
