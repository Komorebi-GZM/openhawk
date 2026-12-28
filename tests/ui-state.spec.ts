import { Context, Effect, Layer, Schema } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";
import { PostHog } from "posthog-node";

import { loaded } from "./loading.ts";
import {
  apiJson,
  E2EProject,
  e2eProject,
  OPENHAWK_URL,
  newPage,
  poll,
  waitForStream,
} from "./openhawk.ts";

const PEOPLE = 30;

const userId = (index: number) => `page-user-${String(index).padStart(2, "0")}`;

class Browser extends Context.Service<
  Browser,
  { readonly browser: Playwright.Browser }
>()("openhawk/tests/ui-state/Browser") {}

const Persons = Schema.Struct({ results: Schema.Array(Schema.Unknown) });
const Issues = Schema.Struct({
  results: Schema.Array(Schema.Struct({ name: Schema.String })),
});

const seeded = Layer.effect(
  Browser,
  Effect.gen(function* seed() {
    const project = yield* E2EProject;
    const posthog = new PostHog(project.token, {
      host: OPENHAWK_URL,
      flushAt: 100,
      flushInterval: 0,
    });
    for (const index of Array.from(
      { length: PEOPLE },
      (_unused, at) => at + 1,
    )) {
      posthog.identify({
        distinctId: userId(index),
        properties: { email: `${userId(index)}@e2e.test` },
      });
      posthog.capture({ distinctId: userId(index), event: "$pageview" });
    }
    posthog.captureException(new TypeError("State e2e"), {
      distinctId: userId(1),
    });
    yield* Effect.promise(() => posthog.shutdown());
    yield* poll(apiJson("/persons/?limit=100", Persons), ({ results }) => {
      expect(results).toHaveLength(PEOPLE);
    });
    yield* poll(apiJson("/error_tracking/issues/", Issues), ({ results }) => {
      expect(results).toHaveLength(1);
    });
    yield* waitForStream(project.id);
    const playwright = yield* Playwright.Playwright;
    return { browser: yield* playwright.launchScoped(chromium) };
  }),
).pipe(Layer.provide(Playwright.layer));

const openApp = (path: string) =>
  Effect.gen(function* signedInPage() {
    const { browser } = yield* Browser;
    const project = yield* E2EProject;
    const page = yield* newPage.pipe(
      Effect.provideService(Playwright.Browser, browser),
    );
    yield* page.goto(`${OPENHAWK_URL}/project/${project.id}${path}`);
    yield* page.use(loaded);
    return { page, base: `${OPENHAWK_URL}/project/${project.id}` };
  });

// https://github.com/Jobflow-io/effect-playwright/blob/37cd83a9f519e324ed7e76c4978a11303fa1e1f9/src/test.ts#L355-L360
test.describe(() => {
  test.layer(Layer.provideMerge(seeded, e2eProject("e2e-ui-state")))((it) => {
    it.describe("pages keep their state in the URL", () => {
      it.effect(
        "keeps primary headers concise, and says when a query finds nothing",
        () =>
          Effect.gen(function* run() {
            const { page } = yield* openApp("");
            yield* page.use(async (ui) => {
              const header = ui.locator(".o-page-head");
              const visit = async (name: string) => {
                const link = ui.getByRole("link", { name, exact: true });
                await link.click();
                await expect(
                  header.getByRole("heading", { name, exact: true }),
                ).toBeVisible();
                await expect(header.locator("p")).toHaveCount(0);
              };
              await visit("Dashboard");
              await visit("People");
              await visit("Recordings");
              await visit("Errors");
              await visit("Settings");
              await visit("SQL");
              const query = ui.getByRole("textbox", { name: "SQL query" });
              await query.fill("select 1 where false");
              await query.press("Control+Enter");
              await expect(
                ui.getByRole("heading", { name: "The query returned no rows" }),
              ).toBeVisible();
            });
          }),
      );

      it.effect("keeps the Errors tab through reload, back and links", () =>
        Effect.gen(function* run() {
          const { page, base } = yield* openApp("/errors");
          yield* page.use(async (ui) => {
            const tab = (name: string) =>
              ui
                .getByRole("radiogroup", { name: "Status" })
                .getByRole("radio", { name, exact: true });
            await expect(tab("Active")).toHaveAttribute("aria-checked", "true");
            await expect(
              ui.getByRole("table", { name: "Issues" }),
            ).toContainText("State e2e");

            await tab("Resolved").click();
            await expect(ui).toHaveURL(`${base}/errors?status=resolved`);
            await expect(ui.getByText("No resolved issues")).toBeVisible();
            await ui.reload();
            await expect(
              ui.getByText(/Choose Resolve on an active issue/u),
            ).toBeVisible();
            await expect(tab("Resolved")).toHaveAttribute(
              "aria-checked",
              "true",
            );
            await expect(ui.getByText("No resolved issues")).toBeVisible();

            await tab("All").click();
            await expect(ui).toHaveURL(`${base}/errors?status=all`);
            await ui.goBack();
            await expect(ui).toHaveURL(`${base}/errors?status=resolved`);
            await expect(tab("Resolved")).toHaveAttribute(
              "aria-checked",
              "true",
            );
            await ui.goBack();
            await expect(ui).toHaveURL(`${base}/errors`);
            await expect(tab("Active")).toHaveAttribute("aria-checked", "true");

            await ui.goto(`${base}/errors?status=bogus&page=0`);
            await expect(tab("Active")).toHaveAttribute("aria-checked", "true");
            await expect(
              ui.getByRole("table", { name: "Issues" }),
            ).toContainText("State e2e");
          });
        }),
      );

      it.effect("keeps issue metadata in view on a phone", () =>
        Effect.gen(function* run() {
          const { page } = yield* openApp("/errors?status=all");
          yield* page.use(async (ui) => {
            await ui.setViewportSize({ width: 320, height: 800 });
            const issues = ui.getByRole("table", { name: "Issues" });
            await expect(issues.getByText("Active")).toBeInViewport();
            await expect(issues.getByRole("cell").last()).toBeInViewport({
              ratio: 1,
            });
            await issues.getByRole("link", { name: /TypeError/u }).click();
            await expect(
              ui.getByText("1 event in the last 7 days"),
            ).toBeInViewport();
            await expect(ui.getByText(/^Last seen /u)).toBeInViewport({
              ratio: 1,
            });
            await expect(
              ui.getByRole("button", { name: "Resolve" }),
            ).toBeInViewport();
          });
        }),
      );

      it.effect("pages, sizes and searches People from the URL", () =>
        Effect.gen(function* run() {
          const { page, base } = yield* openApp("/people");
          yield* page.use(async (ui) => {
            const table = ui.getByRole("table", { name: "People" });
            const people = table.getByRole("link");
            const pages = ui.getByRole("navigation", { name: "Pages" });
            await expect(ui).toHaveURL(`${base}/people`);
            await expect(people).toHaveCount(25);
            await expect(pages).toContainText("1–25");

            await pages.getByRole("link", { name: "Next page" }).click();
            await expect(ui).toHaveURL(`${base}/people?page=2`);
            await expect(people).toHaveCount(PEOPLE - 25);
            await expect(pages).toContainText(`26–${PEOPLE}`);
            await expect(
              pages.getByRole("button", { name: "Next page" }),
            ).toBeDisabled();
            await ui.reload();
            await expect(people).toHaveCount(PEOPLE - 25);
            await ui.goBack();
            await expect(ui).toHaveURL(`${base}/people`);
            await expect(people).toHaveCount(25);

            await ui.goto(`${base}/people?page=9`);
            await expect(ui).toHaveURL(`${base}/people`);
            await expect(people).toHaveCount(25);

            await pages
              .getByRole("combobox", { name: "Rows per page" })
              .click();
            await ui.getByRole("option", { name: "50" }).click();
            await expect(ui).toHaveURL(`${base}/people?size=50`);
            await expect(people).toHaveCount(PEOPLE);
            await expect(pages.getByRole("link")).toHaveCount(0);

            const search = ui.getByRole("searchbox", {
              name: "Search by email, name or distinct ID",
            });
            await search.fill(userId(7));
            await expect(ui).toHaveURL(`${base}/people?size=50&q=${userId(7)}`);
            await expect(people).toHaveCount(1);
            await expect(people).toContainText(userId(7));
            await ui.reload();
            await expect(search).toHaveValue(userId(7));
            await expect(people).toHaveCount(1);
            await search.fill("nobody-here");
            await expect(ui.getByText("No matches")).toBeVisible();
          });
        }),
      );

      it.effect("drills from dashboard panels into their pages", () =>
        Effect.gen(function* run() {
          const { page, base } = yield* openApp("");
          yield* page.use(async (ui) => {
            const errors = ui.getByRole("article", { name: "Open errors" });
            await expect(errors).toContainText("TypeError");
            await errors.getByTestId("panel-body").click();
            await expect(ui).toHaveURL(`${base}/errors?range=30`);
            await expect(
              ui
                .getByRole("radiogroup", { name: "Status" })
                .getByRole("radio", { name: "Active", exact: true }),
            ).toHaveAttribute("aria-checked", "true");
            await ui.goBack();

            await ui
              .getByRole("article", { name: "Top events" })
              .getByRole("link", { name: "Top events" })
              .click();
            await expect(ui).toHaveURL(/\/sql\?q=select/u);
            const query = new URL(ui.url()).searchParams.get("q") ?? "";
            expect(query).toMatch(
              /^select event, count\(\) as events\s+from events/u,
            );
            const results = ui.getByRole("table", { name: "Results" });
            await expect(results).toContainText("$pageview");
            await ui.reload();
            await expect(
              ui.getByRole("textbox", { name: "SQL query" }),
            ).toHaveValue(query);
            await expect(results).toContainText("$pageview");

            const editor = ui.getByRole("textbox", { name: "SQL query" });
            await editor.fill("select 6 * 7 as answer");
            await editor.press("Control+Enter");
            await expect(ui).toHaveURL(/\/sql\?q=select\+6/u);
            await expect(ui.getByRole("cell", { name: "42" })).toBeVisible();
            await ui.goBack();
            await expect(editor).toHaveValue(query);
          });
        }),
      );
    });
  });
});
