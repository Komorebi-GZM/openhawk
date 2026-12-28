import type { Page } from "@playwright/test";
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

const METRIC = "Orders";

const Created = Schema.Struct({ id: Schema.Finite });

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

const addMetric = (dashboard: number, name: string) =>
  post("/insights", {
    name,
    dashboards: [dashboard],
    query: {
      kind: "DataVisualizationNode",
      source: { kind: "HogQLQuery", query: "select 1 as total" },
      display: "BoldNumber",
      chartSettings: { yAxis: [{ column: "total" }] },
    },
  });

class Board extends Context.Service<
  Board,
  { readonly browser: Playwright.Browser; readonly charts: number }
>()("openhawk/tests/tile-menu/Board") {}

const board = Layer.effect(
  Board,
  Effect.gen(function* seed() {
    const project = yield* E2EProject;
    yield* capture("$pageview", "menu-user", new Date().toISOString());
    yield* waitForStream(project.id);
    const { id } = yield* post("/dashboards/", { name: "Shop charts" });
    yield* addMetric(id, METRIC);
    const playwright = yield* Playwright.Playwright;
    return { browser: yield* playwright.launchScoped(chromium), charts: id };
  }),
).pipe(Layer.provide(Playwright.layer));

const openBoard = Effect.gen(function* open() {
  const { browser, charts } = yield* Board;
  const project = yield* E2EProject;
  const page = yield* newPage.pipe(
    Effect.provideService(Playwright.Browser, browser),
  );
  return {
    page,
    home: `${OPENHAWK_URL}/project/${project.id}?dashboard=${charts}`,
  };
});

const fourCharts = (name: string) =>
  Effect.gen(function* create() {
    const { id } = yield* post("/dashboards/", { name });
    for (const chart of ["A", "B", "C", "D"]) {
      yield* addMetric(id, chart);
    }
    const project = yield* E2EProject;
    const { page } = yield* openBoard;
    return {
      page,
      url: `${OPENHAWK_URL}/project/${project.id}?dashboard=${id}`,
    };
  });

const pickMove = async (ui: Page, chart: string, direction: string) => {
  await ui
    .getByRole("button", { name: `Options for ${chart}`, exact: true })
    .click();
  await ui.getByRole("menuitem", { name: direction }).click();
};

test.describe(() => {
  test.layer(Layer.provideMerge(board, e2eProject("e2e-tile-menu")))((it) => {
    for (const [device, viewport] of [
      ["a desktop", { width: 1280, height: 800 }],
      ["a phone", { width: 390, height: 844 }],
    ] as const) {
      it.effect(
        `removes a chart on ${device} from its menu, only after asking`,
        () =>
          Effect.gen(function* run() {
            const { charts } = yield* Board;
            const project = yield* E2EProject;
            const { page, home } = yield* openBoard;
            const name = `Extra on ${device}`;
            yield* addMetric(charts, name);
            yield* page.goto(home);
            yield* page.use(async (ui) => {
              await ui.setViewportSize(viewport);
              const tile = ui.getByRole("article", { name });
              const options = tile.getByRole("button", {
                name: `Options for ${name}`,
              });
              const dialog = ui.getByRole("dialog", {
                name: "Remove this chart?",
              });
              await ui.mouse.move(1, 1);
              await expect(options).toBeVisible();
              await expect(options).toHaveCSS("opacity", "1");

              await options.focus();
              await ui.keyboard.press("Enter");
              await ui.getByRole("menuitem", { name: "Remove chart" }).click();
              await dialog.getByRole("button", { name: "Cancel" }).click();
              await expect(dialog).toHaveCount(0);
              await expect(options).toBeFocused();
              await expect(tile).toBeVisible();

              await options.click();
              await ui.getByRole("menuitem", { name: "Remove chart" }).click();
              const saved = ui.waitForResponse(
                (response) =>
                  response.request().method() === "PATCH" &&
                  response
                    .url()
                    .includes(`/projects/${project.id}/dashboards/${charts}`),
              );
              await dialog.getByRole("button", { name: "Remove" }).click();
              await expect(tile).toHaveCount(0);
              await expect(dialog).toHaveCount(0);
              await expect(ui.getByRole("main").locator(":focus")).toHaveCount(
                1,
              );
              expect((await saved).ok()).toBe(true);
              await ui.reload();
              await expect(
                ui.getByRole("article", { name: METRIC }),
              ).toBeVisible();
              await expect(tile).toHaveCount(0);
            });
          }),
      );
    }

    it.effect("moves a chart from its menu and keeps it there", () =>
      Effect.gen(function* run() {
        const { id } = yield* post("/dashboards/", { name: "Moves" });
        for (const name of ["First", "Second", "Third"]) {
          yield* addMetric(id, name);
        }
        const project = yield* E2EProject;
        const { page } = yield* openBoard;
        yield* page.use(async (ui) => {
          const names = ui.getByRole("article").getByRole("heading");
          const move = async (
            offered: readonly string[],
            picked: string,
            order: readonly string[],
          ) => {
            await ui
              .getByRole("button", { name: "Options for Second" })
              .click();
            await expect(ui.getByRole("menuitem")).toHaveText([
              ...offered,
              "Remove chart",
            ]);
            const saved = ui.waitForResponse(
              (response) => response.request().method() === "PATCH",
            );
            await ui.getByRole("menuitem", { name: picked }).click();
            await expect(names).toHaveText([...order]);
            expect((await saved).ok()).toBe(true);
            await ui.reload();
            await expect(names).toHaveText([...order]);
          };
          await ui.setViewportSize({ width: 1280, height: 800 });
          await ui.goto(
            `${OPENHAWK_URL}/project/${project.id}?dashboard=${id}`,
          );
          await expect(names).toHaveText(["First", "Second", "Third"]);
          await move(["Move left"], "Move left", ["Second", "First", "Third"]);
          await move(["Move right", "Move down"], "Move down", [
            "Third",
            "First",
            "Second",
          ]);
          await ui.setViewportSize({ width: 390, height: 844 });
          await move(["Move up"], "Move up", ["Third", "Second", "First"]);
        });
      }),
    );

    it.effect("keeps a move when the one before it could not be saved", () =>
      Effect.gen(function* run() {
        const { page, url } = yield* fourCharts("One fails");
        yield* page.use(async (ui) => {
          const names = ui.getByRole("article").getByRole("heading");
          const failing = Promise.withResolvers<null>();
          await ui.goto(url);
          await expect(names).toHaveText(["A", "B", "C", "D"]);
          let sent = 0;
          await ui.route("**/dashboards/**", async (route) => {
            if (route.request().method() !== "PATCH") {
              await route.continue();
              return;
            }
            sent += 1;
            if (sent === 1) {
              await failing.promise;
              await route.abort();
              return;
            }
            await route.continue();
          });
          await pickMove(ui, "A", "Move right");
          await pickMove(ui, "C", "Move right");
          await expect(names).toHaveText(["B", "A", "D", "C"]);
          const saved = ui.waitForResponse(
            (response) => response.request().method() === "PATCH",
          );
          failing.resolve(null);
          expect((await saved).ok()).toBe(true);
          await expect(names).toHaveText(["A", "B", "D", "C"]);
          await ui.reload();
          await expect(names).toHaveText(["A", "B", "D", "C"]);
        });
      }),
    );

    it.effect("keeps the moves two people make on one dashboard", () =>
      Effect.gen(function* run() {
        const { page, url } = yield* fourCharts("Two people");
        const { page: colleague } = yield* openBoard;
        yield* page.goto(url);
        yield* colleague.goto(url);
        const moveRight = (shown: typeof page, name: string) =>
          shown.use(async (ui) => {
            const names = ui.getByRole("article").getByRole("heading");
            await expect(names).toHaveText(["A", "B", "C", "D"]);
            const saved = ui.waitForResponse(
              (response) => response.request().method() === "PATCH",
            );
            await pickMove(ui, name, "Move right");
            expect((await saved).ok()).toBe(true);
          });
        yield* moveRight(page, "A");
        yield* moveRight(colleague, "C");
        yield* page.use(async (ui) => {
          await ui.reload();
          await expect(ui.getByRole("article").getByRole("heading")).toHaveText(
            ["B", "A", "D", "C"],
          );
        });
      }),
    );

    it.effect(
      "draws and removes a chart sent as plain SQL without a name",
      () =>
        Effect.gen(function* run() {
          const { id } = yield* post("/dashboards/", { name: "Plain SQL" });
          yield* post("/insights", {
            dashboards: [id],
            query: { kind: "HogQLQuery", query: "select 41 + 1 as answer" },
          });
          const project = yield* E2EProject;
          const { page } = yield* openBoard;
          yield* page.goto(
            `${OPENHAWK_URL}/project/${project.id}?dashboard=${id}`,
          );
          yield* page.use(async (ui) => {
            const tile = ui.getByRole("article", { name: "Untitled" });
            await expect(tile.getByRole("cell", { name: "42" })).toBeVisible();
            await tile
              .getByRole("button", { name: "Options for Untitled" })
              .click();
            await ui.getByRole("menuitem", { name: "Remove chart" }).click();
            await ui
              .getByRole("dialog", { name: "Remove this chart?" })
              .getByRole("button", { name: "Remove" })
              .click();
            await expect(ui.getByText("Removed Untitled.")).toBeVisible();
            await expect(tile).toHaveCount(0);
          });
        }),
    );
  });
});
