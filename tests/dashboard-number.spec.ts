import type { Page, Route } from "@playwright/test";
import { Context, Effect, Layer, Schema } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { trendsInsight } from "../src/server/api/insight-query.ts";
import {
  capture,
  E2EProject,
  e2eProject,
  OPENHAWK_URL,
  waitForStream,
} from "./openhawk.ts";

const PER_DAY = "Views per day";
const COUNTED = "Signups";
const SQL = "Orders";
const NAMES = [PER_DAY, COUNTED, SQL];
const DAY_MS = 86_400_000;
const PANEL_DATA = /\/api\/projects\/\d+\/query/u;
const BUSY = {
  type: "server_error",
  code: "clickhouse_at_capacity",
  detail: "Basin query failed",
  attr: null,
};

const Created = Schema.Struct({ id: Schema.Number });

class Numbers extends Context.Service<
  Numbers,
  { readonly browser: Playwright.Browser; readonly dashboard: number }
>()("openhawk/tests/dashboard-number/Numbers") {}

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

const numbers = Layer.effect(
  Numbers,
  Effect.gen(function* seed() {
    const project = yield* E2EProject;
    const now = Date.now();
    const signUp = (user: string, daysAgo: number) =>
      capture(
        "signed up",
        user,
        new Date(now - daysAgo * DAY_MS).toISOString(),
      );
    yield* signUp("one", 60);
    yield* signUp("two", 60);
    yield* signUp("one", 1);
    yield* signUp("two", 1);
    yield* signUp("three", 1);
    yield* signUp("one", 0);
    yield* waitForStream(project.id);
    const { id: dashboard } = yield* post("/dashboards/", { name: "Numbers" });
    const add = (name: string, query: unknown) =>
      post("/insights", { name, dashboards: [dashboard], query });
    yield* add(PER_DAY, trendsInsight("ActionsLineGraph", 30, "signed up"));
    yield* add(COUNTED, trendsInsight("BoldNumber", 30, "signed up"));
    yield* add(SQL, {
      kind: "DataVisualizationNode",
      source: { kind: "HawkQLQuery", query: "select 4217 as total" },
      display: "BoldNumber",
      chartSettings: { yAxis: [{ column: "total" }] },
    });
    const playwright = yield* Playwright.Playwright;
    return { browser: yield* playwright.launchScoped(chromium), dashboard };
  }),
).pipe(Layer.provide(Playwright.layer));

const openNumbers = (width: number) =>
  Effect.gen(function* open() {
    const { browser, dashboard } = yield* Numbers;
    const project = yield* E2EProject;
    const page = yield* Effect.acquireRelease(
      browser.newPage({
        locale: "en-US",
        viewport: { width, height: 800 },
        permissions: ["local-network-access"],
      }),
      (opened) => Effect.ignore(opened.close),
    );
    return {
      page,
      home: `${OPENHAWK_URL}/project/${project.id}?dashboard=${dashboard}`,
    };
  });

const heights = async (ui: Page) =>
  Promise.all(
    NAMES.map(
      async (name) =>
        (await ui.getByRole("article", { name }).boundingBox())?.height,
    ),
  );

const clipped = (ui: Page) =>
  ui
    .getByTestId("panel-body")
    .evaluateAll((bodies) =>
      bodies.map((body) => body.scrollHeight - body.clientHeight),
    );

test.describe(() => {
  test.layer(Layer.provideMerge(numbers, e2eProject("e2e-dashboard-number")))(
    (it) => {
      it.effect(
        "compares a counted event with the period before, and shows only the number for SQL",
        () =>
          Effect.gen(function* run() {
            const { page, home } = yield* openNumbers(1280);
            yield* page.use(async (ui) => {
              await ui.goto(home);
              const counted = ui.getByRole("article", { name: COUNTED });
              await expect(
                counted.getByText("4", { exact: true }),
              ).toBeVisible();
              await expect(counted).toContainText("Up 50%");
              await expect(counted).toContainText("last 30 days");
              await expect(counted.getByTestId("so-far")).toHaveAttribute(
                "stroke-dasharray",
                "3 3",
              );
              await expect(counted.locator("circle")).toHaveCount(1);
              const sql = ui.getByRole("article", { name: SQL });
              await expect(sql).toContainText("4,217");
              await expect(sql.locator(".recharts-surface")).toHaveCount(0);
              await expect(sql).not.toContainText("%");
            });
          }),
      );

      for (const width of [1280, 390]) {
        it.effect(
          `keeps every chart's height while it loads and if it fails, ${width} pixels wide`,
          () =>
            Effect.gen(function* run() {
              const { page, home } = yield* openNumbers(width);
              yield* page.use(async (ui) => {
                const held: Route[] = [];
                await ui.route(PANEL_DATA, (route) => {
                  held.push(route);
                });
                await ui.goto(home);
                await expect.poll(() => held.length).toBe(NAMES.length);
                const loading = await heights(ui);
                await Promise.all(held.map(async (route) => route.continue()));
                await ui.unroute(PANEL_DATA);
                await expect(ui.locator(".recharts-surface")).toHaveCount(2);
                await expect(ui.getByText("4,217")).toBeVisible();
                expect(await heights(ui)).toEqual(loading);
                expect(await clipped(ui)).toEqual([0, 0, 0]);
                await ui.route(PANEL_DATA, async (route) =>
                  route.fulfill({ status: 503, json: BUSY }),
                );
                await ui.reload();
                await expect(
                  ui.getByRole("button", { name: "Try again" }),
                ).toHaveCount(NAMES.length);
                expect(await heights(ui)).toEqual(loading);
                expect(await clipped(ui)).toEqual([0, 0, 0]);
              });
            }),
        );
      }
    },
  );
});
