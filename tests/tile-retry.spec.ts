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

const TILE = "Retry metric";
const SQL_PATH = /\/api\/projects\/\d+\/query$/u;
const BUSY = {
  type: "server_error",
  code: "clickhouse_at_capacity",
  detail: "Basin query failed",
  attr: null,
};
const FAILED = {
  type: "server_error",
  code: "error",
  detail: "Something went wrong.",
  attr: null,
};

const Dashboards = Schema.Struct({
  results: Schema.Array(Schema.Struct({ id: Schema.Number })),
});

class Board extends Context.Service<
  Board,
  { readonly browser: Playwright.Browser }
>()("openhawk/tests/tile-retry/Board") {}

const board = Layer.effect(
  Board,
  Effect.gen(function* seed() {
    const project = yield* E2EProject;
    yield* capture("$pageview", "retry-user", new Date().toISOString());
    yield* waitForStream(project.id);
    const { results } = yield* apiJson("/dashboards/", Dashboards);
    yield* HttpClient.execute(
      HttpClientRequest.post(
        `${OPENHAWK_URL}/api/projects/${project.id}/insights`,
      ).pipe(
        HttpClientRequest.bearerToken(project.apiKey),
        HttpClientRequest.bodyJsonUnsafe({
          name: TILE,
          dashboards: results.map(({ id }) => id),
          query: {
            kind: "DataVisualizationNode",
            source: { kind: "HawkQLQuery", query: "select 4217 as n" },
          },
        }),
      ),
    ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    const playwright = yield* Playwright.Playwright;
    return { browser: yield* playwright.launchScoped(chromium) };
  }),
).pipe(Layer.provide(Playwright.layer));

const retriesAfter = (failure: typeof BUSY | typeof FAILED, title: RegExp) =>
  Effect.gen(function* run() {
    const { browser } = yield* Board;
    const project = yield* E2EProject;
    const page = yield* newPage.pipe(
      Effect.provideService(Playwright.Browser, browser),
    );
    const home = `${OPENHAWK_URL}/project/${project.id}`;
    yield* page.use(async (ui) => {
      await ui.route(SQL_PATH, async (route) =>
        route.fulfill({ status: 503, json: failure }),
      );
      await ui.goto(home);
      const tile = ui.getByRole("article", { name: TILE });
      await expect(tile.getByRole("heading", { name: title })).toBeVisible();
      await expect(tile).not.toContainText("4,217");
      await ui.unroute(SQL_PATH);
      await tile.getByRole("button", { name: "Try again" }).click();
      await expect(tile).toContainText("4,217");
      await expect(tile.getByRole("heading", { name: title })).toHaveCount(0);
      expect(ui.url()).toBe(home);
    });
  });

const sqlPageRetries = Effect.gen(function* run() {
  const { browser } = yield* Board;
  const project = yield* E2EProject;
  const page = yield* newPage.pipe(
    Effect.provideService(Playwright.Browser, browser),
  );
  yield* page.use(async (ui) => {
    await ui.route(SQL_PATH, async (route) =>
      route.fulfill({ status: 503, json: BUSY }),
    );
    await ui.goto(
      `${OPENHAWK_URL}/project/${project.id}/sql?q=${encodeURIComponent("select 4217 as n")}`,
    );
    const main = ui.getByRole("main");
    await expect(
      main.getByRole("heading", { name: "The database is busy" }),
    ).toBeVisible();
    await ui.unroute(SQL_PATH);
    await main.getByRole("button", { name: "Try again" }).click();
    await expect(main.getByRole("table")).toContainText("4,217");
  });
});

test.describe(() => {
  test.layer(Layer.provideMerge(board, e2eProject("e2e-tile-retry")))((it) => {
    it.effect("loads a chart again after the database was busy", () =>
      retriesAfter(BUSY, /The database is busy/u),
    );

    it.effect("loads a chart again after it failed", () =>
      retriesAfter(FAILED, /This didn't load/u),
    );

    it.effect(
      "runs the query again after the database was busy",
      () => sqlPageRetries,
    );
  });
});
