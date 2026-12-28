import { Context, Effect, Layer, Schema } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { dateRange, pickDateRange } from "./date-range.ts";
import {
  apiJson,
  capture,
  E2EProject,
  e2eProject,
  OPENHAWK_URL,
  newPage,
  poll,
  waitForStream,
} from "./openhawk.ts";

const DAY = 24 * 60 * 60 * 1000;
const TILE = "Events in range";
const QUERY = "select count() as n from events where {filters}";
const FIXED_TILE = "Events in 30 days";
const FIXED_QUERY =
  "select count() as n from events where timestamp > now() - interval 30 day";
const DAYS_AGO = [3, 20, 60];

const inLast = (days: number) => DAYS_AGO.filter((ago) => ago < days).length;

const Dashboard = Schema.Struct({ id: Schema.Number });
const Dashboards = Schema.Struct({ results: Schema.Array(Dashboard) });
const Answer = Schema.Struct({
  results: Schema.Array(Schema.Tuple([Schema.Number])),
});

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
    return yield* response.json;
  });

const counted = (filters: Readonly<Record<string, unknown>>) =>
  Effect.flatMap(
    post("/query", {
      query: { kind: "HogQLQuery", query: QUERY, ...filters },
    }),
    Schema.decodeUnknownEffect(Answer),
  ).pipe(Effect.map(({ results }) => results[0]?.[0]));

class Board extends Context.Service<
  Board,
  { readonly browser: Playwright.Browser }
>()("openhawk/tests/dashboard-filters/Board") {}

const board = Layer.effect(
  Board,
  Effect.gen(function* seed() {
    const now = Date.now();
    for (const ago of DAYS_AGO) {
      yield* capture(
        "report_opened",
        "filters-user",
        new Date(now - ago * DAY).toISOString(),
      );
    }
    yield* poll(counted({}), (count) => {
      expect(count).toBe(DAYS_AGO.length);
    });
    const { results } = yield* apiJson("/dashboards/", Dashboards);
    for (const [name, query] of [
      [TILE, QUERY],
      [FIXED_TILE, FIXED_QUERY],
    ]) {
      yield* post("/insights", {
        name,
        dashboards: results.map(({ id }) => id),
        query: {
          kind: "DataVisualizationNode",
          source: { kind: "HawkQLQuery", query },
        },
      });
    }
    const playwright = yield* Playwright.Playwright;
    return { browser: yield* playwright.launchScoped(chromium) };
  }),
).pipe(Layer.provide(Playwright.layer));

test.describe(() => {
  test.layer(Layer.provideMerge(board, e2eProject("e2e-dashboard-filters")))(
    (it) => {
      it.effect(
        "applies a query's date range filter in place of {filters}",
        () =>
          Effect.gen(function* run() {
            for (const days of [7, 30, 90]) {
              expect(
                yield* counted({
                  filters: { dateRange: { date_from: `-${days}d` } },
                }),
              ).toBe(inLast(days));
            }
            expect(
              yield* counted({ filters: { dateRange: { date_from: "all" } } }),
            ).toBe(DAYS_AGO.length);
            expect(yield* counted({ filters: {} })).toBe(DAYS_AGO.length);
            expect(yield* counted({})).toBe(DAYS_AGO.length);
          }),
      );

      it.effect(
        "applies the dashboard date range to a SQL chart that uses {filters}, and to no other",
        () =>
          Effect.gen(function* run() {
            const { browser } = yield* Board;
            const project = yield* E2EProject;
            const page = yield* newPage.pipe(
              Effect.provideService(Playwright.Browser, browser),
            );
            yield* page.goto(`${OPENHAWK_URL}/project/${project.id}`);
            yield* page.use(async (ui) => {
              const tile = ui.getByRole("article", { name: TILE });
              await expect(tile.getByRole("cell")).toHaveText(
                String(inLast(30)),
              );
              const fixed = ui.getByRole("article", { name: FIXED_TILE });
              await expect(fixed.getByRole("cell")).toHaveText(
                String(inLast(30)),
              );
              await pickDateRange(ui, "Last 7 days");
              await expect(tile.getByRole("cell")).toHaveText(
                String(inLast(7)),
              );
              await expect(fixed.getByRole("cell")).toHaveText(
                String(inLast(30)),
              );
              await pickDateRange(ui, "Last 90 days");
              await expect(tile.getByRole("cell")).toHaveText(
                String(inLast(90)),
              );
              await expect(fixed.getByRole("cell")).toHaveText(
                String(inLast(30)),
              );
            });
          }),
      );

      it.effect("opens a dashboard with the date range saved with it", () =>
        Effect.gen(function* run() {
          const { browser } = yield* Board;
          const project = yield* E2EProject;
          const { id } = yield* Effect.flatMap(
            post("/dashboards", {
              name: "Week",
              filters: { date_from: "-7d" },
            }),
            Schema.decodeUnknownEffect(Dashboard),
          );
          yield* post("/insights", {
            name: TILE,
            dashboards: [id],
            query: {
              kind: "DataVisualizationNode",
              source: { kind: "HawkQLQuery", query: QUERY },
            },
          });
          const page = yield* newPage.pipe(
            Effect.provideService(Playwright.Browser, browser),
          );
          yield* page.goto(
            `${OPENHAWK_URL}/project/${project.id}?dashboard=${id}`,
          );
          yield* page.use(async (ui) => {
            const shown = ui.getByRole("article", { name: TILE });
            await expect(shown.getByRole("cell")).toHaveText(String(inLast(7)));
            await expect(dateRange(ui)).toContainText("Last 7 days");
            await pickDateRange(ui, "Last 30 days");
            await expect(shown.getByRole("cell")).toHaveText(
              String(inLast(30)),
            );
          });
        }),
      );

      it.effect("counts the event that was picked, whatever its name", () =>
        Effect.gen(function* run() {
          const { browser } = yield* Board;
          const project = yield* E2EProject;
          yield* capture("__all__", "filters-user", new Date().toISOString());
          yield* poll(counted({}), (count) => {
            expect(count).toBe(DAYS_AGO.length + 1);
          });
          yield* waitForStream(project.id);
          const page = yield* newPage.pipe(
            Effect.provideService(Playwright.Browser, browser),
          );
          yield* page.goto(`${OPENHAWK_URL}/project/${project.id}`);
          yield* page.use(async (ui) => {
            await ui.getByRole("button", { name: "Add chart" }).click();
            const dialog = ui.getByRole("dialog");
            await dialog
              .getByRole("button", { name: /^Count of one event/u })
              .click();
            await dialog.getByRole("combobox", { name: "Event" }).click();
            await ui.getByRole("option", { name: "__all__" }).click();
            await dialog.getByRole("button", { name: "Add chart" }).click();
            await expect(
              ui
                .getByRole("article", { name: "__all__" })
                .getByText("1", { exact: true }),
            ).toBeVisible();
          });
        }),
      );
    },
  );
});
