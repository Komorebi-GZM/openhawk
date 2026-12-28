import { Context, Effect, Layer, Schema } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";

import { markFirstEvent } from "./database.ts";
import { dateRange } from "./date-range.ts";
import {
  api,
  capture,
  E2EProject,
  e2eProject,
  OPENHAWK_URL,
  newPage,
  pageSnapshots,
  poll,
  scopedProject,
  sendSnapshots,
} from "./openhawk.ts";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const NOAH = "cus_noah_fields";
const ANON = "0193f1b2-7c4e-7a10-8a3c-5d2e1f0b9c47";
const LONG_KEY = "$initial_geoip_subdivision_1_code";
const SEARCH = "Search by email, name or distinct ID";
const PERSON_API = /\/api\/projects\/\d+\/persons\/[^/?]+\/?(?:\?.*)?$/u;
const PERSON_LIST = /\/api\/projects\/\d+\/persons\/?(?:\?.*)?$/u;

const PersonList = Schema.Struct({
  results: Schema.Array(Schema.Struct({ id: Schema.String })),
});

class Seeded extends Context.Service<
  Seeded,
  { readonly browser: Playwright.Browser; readonly anonId: string }
>()("openhawk/tests/people-pages/Seeded") {}

const seeded = Layer.effect(
  Seeded,
  Effect.gen(function* seed() {
    const at = Date.now() - 5 * MINUTE;
    yield* capture("$pageview", NOAH, new Date(at - 3 * HOUR).toISOString(), {
      $current_url: "https://shop.test/cart",
      $set: {
        email: "noah@e2e.test",
        name: "Noah Fields",
        plan: "pro",
        utm_source: "",
        $initial_gclid: null,
        [LONG_KEY]: "CA",
        $browser: "Chrome",
        $os: "Mac OS X",
      },
    });
    yield* capture("$pageview", NOAH, new Date(at).toISOString(), {
      $current_url: "https://shop.test/checkout",
    });
    yield* sendSnapshots(
      NOAH,
      "e2e-people-pages-noah",
      pageSnapshots("https://shop.test/cart", at),
    );
    yield* capture("$pageview", ANON, new Date(at).toISOString(), {
      $current_url: "https://shop.test/",
    });
    yield* poll(api("/persons/"), ({ text }) => {
      expect(text).toContain(NOAH);
      expect(text).toContain(ANON);
    });
    yield* poll(api("/session_recordings/"), ({ text }) => {
      expect(text).toContain("e2e-people-pages-noah");
    });
    const { body } = yield* api(`/persons/?distinct_id=${ANON}`);
    const anonId = yield* Schema.decodeUnknownEffect(PersonList)(body).pipe(
      Effect.map(({ results }) => results[0]?.id ?? ""),
    );
    const playwright = yield* Playwright.Playwright;
    return { browser: yield* playwright.launchScoped(chromium), anonId };
  }),
).pipe(Layer.provide(Playwright.layer));

const openPage = () =>
  Effect.gen(function* open() {
    const { browser, anonId } = yield* Seeded;
    const project = yield* E2EProject;
    const page = yield* newPage.pipe(
      Effect.provideService(Playwright.Browser, browser),
    );
    yield* page.use(async (ui) => {
      await ui.setViewportSize({ width: 1280, height: 800 });
    });
    return { page, base: `${OPENHAWK_URL}/project/${project.id}`, anonId };
  });

test.describe(() => {
  test.layer(
    Layer.provideMerge(
      seeded,
      e2eProject("e2e-people-pages", { recording: true }),
    ),
  )((it) => {
    it.effect(
      "lists people without repeating their times and marks the sort",
      () =>
        Effect.gen(function* run() {
          const { page, base } = yield* openPage();
          yield* page.use(async (ui) => {
            await ui.goto(`${base}/people`);
            const table = ui.getByRole("table", { name: "People" });
            await expect(table.getByRole("link")).toHaveCount(2);
            const anon = table.getByRole("row").filter({ hasText: ANON });
            await expect(anon).not.toContainText("Anonymous");
            await expect(anon).not.toContainText("Last seen");
            const times = async (distinctId: string) =>
              table
                .getByRole("row")
                .filter({ hasText: distinctId })
                .getByRole("cell")
                .evaluateAll((cells) =>
                  cells.slice(1).map((cell) => cell.textContent),
                );
            const [anonLast, anonFirst] = await times(ANON);
            expect(anonFirst).toMatch(/^\d+ minutes ago$/u);
            expect(anonLast).toBe(anonFirst);
            const [noahLast, noahFirst] = await times("noah@e2e.test");
            expect(noahFirst).toBe("3 hours ago");
            expect(noahLast).toMatch(/^(?:\d+ minutes|1 hour) ago$/u);
            await expect(
              ui.getByRole("searchbox", { name: SEARCH }),
            ).toBeVisible();
          });
        }),
    );

    it.effect(
      "opens a person on their events and keeps recordings and properties in tabs",
      () =>
        Effect.gen(function* run() {
          const { page, base } = yield* openPage();
          yield* page.use(async (ui) => {
            await ui.goto(`${base}/people`);
            await ui
              .getByRole("table", { name: "People" })
              .getByRole("link", { name: /noah@e2e\.test/u })
              .click();
            await expect(
              ui.getByRole("heading", { level: 1, name: "noah@e2e.test" }),
            ).toBeVisible();
            const header = ui.locator("header", {
              has: ui.getByRole("heading", { level: 1 }),
            });
            await expect(header).toContainText("Noah Fields");
            await expect(header).toContainText("Chrome on Mac OS X");
            await expect(header).not.toContainText("Anonymous");
            await expect(header).not.toContainText(NOAH);
            const tabs = ui.getByRole("navigation", { name: "Person" });
            const range = dateRange(ui);
            const events = ui.getByRole("table", { name: "Events" });
            await expect(events).toContainText("Pageview");
            await expect(
              events.getByText("/checkout", { exact: true }),
            ).toHaveAttribute("title", "https://shop.test/checkout");
            await expect(range).toContainText("Last 24 hours");

            await tabs.getByRole("link", { name: "Recordings" }).click();
            await expect(
              ui
                .getByRole("table", { name: "Recordings" })
                .getByRole("link", { name: "/cart", exact: true }),
            ).toBeVisible();
            await expect(events).toHaveCount(0);
            await expect(range).toHaveCount(0);

            await tabs.getByRole("link", { name: "Properties" }).click();
            const list = ui.locator('dl[aria-label="Properties"]');
            await expect
              .poll(async () =>
                (await list.locator("dt").allInnerTexts()).slice(0, 5),
              )
              .toEqual(["Distinct ID", "email", "name", "plan", "Browser"]);
            await expect(list).toContainText("Initial subdivision 1 code");
            await expect(list).not.toContainText("utm_source");
            await expect(list).not.toContainText("gclid");
            await expect(range).toHaveCount(0);
            await ui.reload();
            await expect(list).toContainText("pro");
          });
        }),
    );

    it.effect("marks an anonymous person in the page header", () =>
      Effect.gen(function* run() {
        const { page, base } = yield* openPage();
        yield* page.use(async (ui) => {
          await ui.goto(`${base}/people?q=${ANON}`);
          await ui
            .getByRole("table", { name: "People" })
            .getByRole("link")
            .first()
            .click();
          const header = ui.locator("header", {
            has: ui.getByRole("heading", { level: 1 }),
          });
          await expect(header.getByRole("heading")).toHaveText(ANON);
          await expect(header).toContainText("Anonymous");
        });
      }),
    );

    it.effect("offers an exact lookup when a search runs out of time", () =>
      Effect.gen(function* run() {
        const { page, base } = yield* openPage();
        yield* page.use(async (ui) => {
          await ui.route(PERSON_LIST, async (route) =>
            new URL(route.request().url()).searchParams.has("search")
              ? route.fulfill({
                  status: 504,
                  json: {
                    type: "server_error",
                    code: "query_timeout",
                    detail: "Too many people to search",
                    attr: null,
                  },
                })
              : route.continue(),
          );
          await ui.goto(`${base}/people?q=${NOAH}`);
          await expect(
            ui.getByText("Too many people to search them all"),
          ).toBeVisible();
          await expect(ui.getByText("No matches")).toHaveCount(0);
          await ui
            .getByRole("button", { name: "Find this exact distinct ID" })
            .click();
          const table = ui.getByRole("table", { name: "People" });
          await expect(table.getByRole("link")).toHaveCount(1);
          await expect(table).toContainText("noah@e2e.test");
          await ui.goto(`${base}/people?q=cus_noah`);
          await ui
            .getByRole("button", { name: "Find this exact distinct ID" })
            .click();
          await expect(
            ui.getByText(
              "Nobody in this project has exactly this distinct ID.",
            ),
          ).toBeVisible();
        });
      }),
    );

    it.effect("keeps the page's shape while People and a person load", () =>
      Effect.gen(function* run() {
        const { page, base, anonId } = yield* openPage();
        yield* page.use(async (ui) => {
          await ui.goto(base);
          await expect(ui.getByRole("heading", { level: 1 })).not.toBeEmpty();
          const lists = Promise.withResolvers<void>();
          await ui.route(PERSON_LIST, async (route) => {
            await lists.promise;
            await route.continue();
          });
          await ui.getByRole("link", { name: "People", exact: true }).click();
          const table = ui.getByRole("table", { name: "People" });
          await expect(table).toHaveAttribute("aria-busy", "true");
          await expect(
            table.getByRole("columnheader", { name: "Person" }),
          ).toBeVisible();
          await expect(
            ui.getByRole("searchbox", { name: SEARCH }),
          ).toBeVisible();
          lists.resolve();
          await expect(table.getByRole("link")).toHaveCount(2);

          const held = Promise.withResolvers<void>();
          await ui.route(PERSON_API, async (route) => {
            await held.promise;
            await route.continue();
          });
          await table
            .getByRole("link", { name: new RegExp(ANON, "u") })
            .click();
          await expect(ui).toHaveURL(new RegExp(anonId, "u"));
          const crumbs = ui.getByRole("navigation", { name: "Breadcrumb" });
          await expect(
            crumbs.getByRole("link", { name: "People" }),
          ).toBeVisible();
          await expect(
            ui.getByRole("heading", { level: 1 }).getByLabel("Loading"),
          ).toBeVisible();
          held.resolve();
          await expect(
            ui.getByRole("heading", { level: 1, name: ANON }),
          ).toBeVisible();
        });
      }),
    );

    it.effect("shows no search bar on a project with no people", () =>
      Effect.gen(function* run() {
        const empty = yield* scopedProject("e2e people pages empty");
        yield* markFirstEvent(empty.id);
        const { page } = yield* openPage();
        yield* page.use(async (ui) => {
          await ui.goto(`${OPENHAWK_URL}/project/${empty.id}/people`);
          await expect(ui.getByText("No people yet")).toBeVisible();
          await expect(ui.getByRole("search")).toHaveCount(0);
        });
      }),
    );

    it.effect("keeps waiting for the first person while checks fail", () =>
      Effect.gen(function* run() {
        const empty = yield* scopedProject("e2e people pages failing");
        yield* markFirstEvent(empty.id);
        const { page } = yield* openPage();
        yield* page.use(async (ui) => {
          await ui.goto(`${OPENHAWK_URL}/project/${empty.id}/people`);
          await expect(ui.getByText("No people yet")).toBeVisible();
          await ui.route(PERSON_LIST, async (route) =>
            route.fulfill({ status: 503, body: "" }),
          );
          const checked = async (status: number) =>
            ui.waitForResponse(
              (response) =>
                PERSON_LIST.test(response.url()) &&
                response.status() === status,
            );
          await checked(503);
          await checked(503);
          await expect(ui.getByText("No people yet")).toBeVisible();
          await expect(ui.getByRole("search")).toHaveCount(0);
          await ui.unroute(PERSON_LIST);
          await checked(200);
          await expect(ui.getByText("No people yet")).toBeVisible();
        });
      }),
    );
  });
});
