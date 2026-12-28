import type { Page } from "@playwright/test";
import { Effect, Layer, Schema } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";

import { dateRange, pickDateRange } from "./date-range.ts";
import {
  apiJson,
  capture,
  E2EProject,
  e2eProject,
  newPage,
  OPENHAWK_URL,
  poll,
} from "./openhawk.ts";

const MINUTE = 60 * 1000;
const QUIET = 25;
const LOUD = "Loudest and oldest";
const ISSUE_DATA = /\/api\/projects\/\d+\/(?:query|error_tracking)/u;

const thrown = (value: string, minutes: number) =>
  capture(
    "$exception",
    "errors-table-user",
    new Date(Date.now() - minutes * MINUTE).toISOString(),
    {
      $exception_fingerprint: value,
      $exception_list: [{ type: "Error", value }],
    },
  );

const Issues = Schema.Struct({ count: Schema.Finite });

const seeded = Layer.effectDiscard(
  Effect.gen(function* seed() {
    for (let index = 1; index <= QUIET; index += 1) {
      yield* thrown(`Quiet ${index}`, index);
    }
    yield* thrown(LOUD, QUIET + 1);
    yield* thrown(LOUD, QUIET + 2);
    yield* poll(apiJson("/error_tracking/issues/", Issues), ({ count }) => {
      expect(count).toBe(QUIET + 1);
    });
  }),
);

const browser = Layer.effect(
  Playwright.Browser,
  Effect.gen(function* launch() {
    const playwright = yield* Playwright.Playwright;
    return yield* playwright.launchScoped(chromium);
  }),
).pipe(Layer.provide(Playwright.layer));

const openErrors = (query: string) =>
  Effect.gen(function* open() {
    const project = yield* E2EProject;
    const page = yield* newPage;
    yield* page.goto(`${OPENHAWK_URL}/project/${project.id}/errors?${query}`);
    return page;
  });

const tableOf = (ui: Page) => ui.getByRole("table", { name: "Issues" });

const header = (ui: Page, name: string) =>
  tableOf(ui).getByRole("columnheader", { name });

const firstIssue = (ui: Page) => tableOf(ui).getByRole("link").first();

test.describe(() => {
  test.layer(
    Layer.provideMerge(
      Layer.merge(seeded, browser),
      e2eProject("e2e-errors-table"),
    ),
  )((it) => {
    it.effect(
      "sorts all pages from the column headers, by mouse and keyboard, and keeps the order in the address",
      () =>
        Effect.gen(function* run() {
          const page = yield* openErrors("page=2");
          yield* page.use(async (ui) => {
            await expect(firstIssue(ui)).toContainText(LOUD);
            await expect(header(ui, "Last seen")).toHaveAttribute(
              "aria-sort",
              "descending",
            );
            await header(ui, "Events").getByRole("button").click();
            await expect(ui).toHaveURL(/\?orderBy=occurrences$/u);
            await expect(firstIssue(ui)).toContainText(LOUD);
            await expect(header(ui, "Events")).toHaveAttribute(
              "aria-sort",
              "descending",
            );
            await expect(header(ui, "Last seen")).not.toHaveAttribute(
              "aria-sort",
            );
            await expect(
              header(ui, "Events").getByRole("button"),
            ).toBeFocused();
            await ui.keyboard.press("Enter");
            await expect(header(ui, "Events")).toHaveAttribute(
              "aria-sort",
              "ascending",
            );
            await expect(firstIssue(ui)).toContainText("Quiet 1");
            await ui.keyboard.press("Tab");
            await ui.keyboard.press("Space");
            await expect(firstIssue(ui)).toContainText("Quiet 1");
            await ui.keyboard.press("Space");
            await expect(firstIssue(ui)).toContainText(LOUD);
            await ui.reload();
            await expect(header(ui, "Last seen")).toHaveAttribute(
              "aria-sort",
              "ascending",
            );
            await expect(firstIssue(ui)).toContainText(LOUD);
            await expect(tableOf(ui).getByRole("button")).toHaveCount(2);
          });
        }),
    );

    it.effect(
      "searches all pages, keeps the search in the address and says when nothing matches",
      () =>
        Effect.gen(function* run() {
          const page = yield* openErrors("page=2");
          yield* page.use(async (ui) => {
            const search = ui.getByRole("search", { name: "Errors" });
            await search.getByRole("searchbox").fill("quiet 25");
            await expect(ui).toHaveURL(/\?q=quiet(?:\+|%20)25$/u);
            await expect(tableOf(ui).getByRole("link")).toHaveCount(1);
            await expect(firstIssue(ui)).toContainText("Quiet 25");
            await ui.reload();
            await expect(search.getByRole("searchbox")).toHaveValue("quiet 25");
            await expect(tableOf(ui).getByRole("link")).toHaveCount(1);
            await search.getByRole("searchbox").fill("no such error");
            await expect(ui.getByText("No matches")).toBeVisible();
            await search.getByRole("button", { name: "Clear Errors" }).click();
            await expect(firstIssue(ui)).toContainText("Quiet 1");
          });
        }),
    );

    it.effect("keeps the filters in place when the date range changes", () =>
      Effect.gen(function* run() {
        const page = yield* openErrors("range=7");
        yield* page.use(async (ui) => {
          await expect(firstIssue(ui)).toBeVisible();
          const status = ui.getByRole("radiogroup", { name: "Status" });
          const before = await status.boundingBox();
          await pickDateRange(ui, "Last 24 hours");
          await expect(dateRange(ui)).toContainText("Last 24 hours");
          expect(await status.boundingBox()).toStrictEqual(before);
          await pickDateRange(ui, "All time");
          await expect(dateRange(ui)).toContainText("All time");
          expect(await status.boundingBox()).toStrictEqual(before);
        });
      }),
    );

    it.effect(
      "keeps the error and its stack trace on screen while another time range loads",
      () =>
        Effect.gen(function* run() {
          const page = yield* openErrors("q=loudest");
          yield* page.use(async (ui) => {
            await firstIssue(ui).click();
            const trace = ui.getByTestId("stack-trace");
            const events = ui.getByRole("table", { name: "Events" });
            await expect(trace).toContainText(`Error: ${LOUD}`);
            await expect(events.getByRole("cell").first()).toBeVisible();
            const counted = ui.getByText("2 events in the last 7 days");
            await expect(counted).toBeVisible();
            const answers = Promise.withResolvers<null>();
            await ui.route(ISSUE_DATA, async (route) => {
              await answers.promise;
              await route.continue();
            });
            await pickDateRange(ui, "Last 90 days");
            await expect(events).toHaveAttribute("aria-busy", "true");
            await expect(ui).toHaveURL(/range=90/u);
            await expect(trace).toContainText(`Error: ${LOUD}`);
            await expect(
              ui.getByRole("button", { name: "Resolve" }),
            ).toBeVisible();
            await expect(counted).toBeVisible();
            answers.resolve(null);
            await expect(
              ui.getByText("2 events in the last 90 days"),
            ).toBeVisible();
            await expect(events.getByRole("cell").first()).toBeVisible();
          });
        }),
    );
  });
});
