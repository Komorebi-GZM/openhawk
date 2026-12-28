import type { Locator } from "@playwright/test";
import { Context, Effect, Layer } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";

import {
  capture,
  E2EProject,
  e2eProject,
  OPENHAWK_URL,
  poll,
  rawRows,
} from "./openhawk.ts";

const WINDOWS =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const VIEWPORT = { width: 1280, height: 800 };
const WIDE_ROW = Array.from(
  { length: 80 },
  (_unused, at) => `${at} as c${at}`,
).join(", ");

class Browser extends Context.Service<
  Browser,
  { readonly browser: Playwright.Browser }
>()("openhawk/tests/sql-results/Browser") {}

const seeded = Layer.effect(
  Browser,
  Effect.gen(function* seed() {
    const project = yield* E2EProject;
    yield* capture("$pageview", "sql-results-user", new Date().toISOString());
    yield* capture("signed_up", "sql-results-user", new Date().toISOString());
    yield* poll(rawRows(project.id), (batch) => {
      expect(batch.length).toBeGreaterThanOrEqual(2);
    });
    const playwright = yield* Playwright.Playwright;
    return { browser: yield* playwright.launchScoped(chromium) };
  }),
).pipe(Layer.provide(Playwright.layer));

const openSql = (query: string | null, userAgent = WINDOWS) =>
  Effect.gen(function* open() {
    const { browser } = yield* Browser;
    const project = yield* E2EProject;
    const page = yield* Effect.acquireRelease(
      browser.newPage({
        locale: "en-US",
        userAgent,
        viewport: VIEWPORT,
        permissions: ["local-network-access"],
      }),
      (opened) => Effect.ignore(opened.close),
    );
    yield* page.goto(
      `${OPENHAWK_URL}/project/${project.id}/sql${query === null ? "" : `?q=${encodeURIComponent(query)}`}`,
    );
    return page;
  });

const rightEdge = (locator: Locator) =>
  locator.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return range.getBoundingClientRect().right;
  });

test.describe(() => {
  test.layer(Layer.provideMerge(seeded, e2eProject("e2e-sql-results")))(
    (it) => {
      it.effect(
        "right-aligns number columns under their heading, with separators",
        () =>
          Effect.gen(function* run() {
            const page = yield* openSql(
              "select event as label, 1969 as orders, if(event = 'signed_up', 1234567, 0.0001) as total from events group by event order by event",
            );
            yield* page.use(async (ui) => {
              const table = ui.getByRole("table", { name: "Results" });
              await expect(table).toContainText("1,234,567");
              const totals = [
                table.getByRole("cell", { name: "1,234,567" }),
                table.getByRole("cell", { name: "0.0001" }),
              ];
              await Promise.all(
                totals.map(async (cell) => expect(cell).toBeVisible()),
              );
              await expect(
                table.getByRole("cell", { name: "1,969" }),
              ).toHaveCount(2);
              const heading = table
                .getByRole("columnheader", { name: "total" })
                .getByText("total");
              const edges = await Promise.all(
                [heading, ...totals].map(async (cell) => rightEdge(cell)),
              );
              expect(
                edges.map((edge) => Math.abs(edge - (edges[0] ?? 0)) <= 1),
              ).toEqual(edges.map(() => true));
              const label = table.getByRole("cell", { name: "signed_up" });
              const labelHeading = table.getByRole("columnheader", {
                name: "label",
              });
              const labelBox = await label.boundingBox();
              const labelHeadingBox = await labelHeading.boundingBox();
              expect(
                Math.abs((labelBox?.x ?? 0) - (labelHeadingBox?.x ?? 1000)),
              ).toBeLessThanOrEqual(1);
            });
          }),
      );

      it.effect("names the row count and the run time over the results", () =>
        Effect.gen(function* run() {
          const page = yield* openSql("select 1 as one, 2 as two");
          yield* page.use(async (ui) => {
            await expect(
              ui.getByRole("heading", { name: /^Results/u }),
            ).toHaveText(/^Results\s*1 row in \d+(?:\.\d+)? s$/u);
          });
        }),
      );

      it.effect("says the query returned no rows when it is empty", () =>
        Effect.gen(function* run() {
          const page = yield* openSql("select 1 as one where false");
          yield* page.use(async (ui) => {
            await expect(
              ui.getByRole("heading", { name: "The query returned no rows" }),
            ).toBeVisible();
            await expect(ui.getByRole("main")).not.toContainText(/filters/u);
          });
        }),
      );

      it.effect("shows the run shortcut of the reader's platform", () =>
        Effect.gen(function* run() {
          const windows = yield* openSql(null, WINDOWS);
          yield* windows.use(async (ui) => {
            await expect(
              ui.getByRole("form", { name: "SQL" }).locator("kbd"),
            ).toHaveText("Ctrl ↵");
          });
          const mac = yield* openSql(null, MAC);
          yield* mac.use(async (ui) => {
            await expect(
              ui.getByRole("form", { name: "SQL" }).locator("kbd"),
            ).toHaveText("⌘↵");
          });
        }),
      );

      it.effect("focuses the query on arrival", () =>
        Effect.gen(function* run() {
          const page = yield* openSql(null);
          yield* page.use(async (ui) => {
            await expect(
              ui.getByRole("textbox", { name: "SQL query" }),
            ).toBeFocused();
          });
        }),
      );

      it.effect("keeps a long JSON result inside a scrolling box", () =>
        Effect.gen(function* run() {
          const page = yield* openSql(`select ${WIDE_ROW}`);
          yield* page.use(async (ui) => {
            await ui
              .getByRole("radiogroup", { name: "Results view" })
              .getByRole("radio", { name: "JSON" })
              .click();
            const json = ui.getByLabel("Results as JSON");
            await expect(json).toContainText('"c79": 79');
            const { height, scrolls } = await json.evaluate((node) => ({
              height: node.getBoundingClientRect().height,
              scrolls: node.scrollHeight > node.clientHeight,
            }));
            expect(scrolls).toBe(true);
            expect(height).toBeLessThanOrEqual(VIEWPORT.height * 0.6 + 1);
          });
        }),
      );
    },
  );
});
