import type { Page } from "@playwright/test";
import { Context, Effect, Layer, Schema } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";

import { pickDateRange } from "./date-range.ts";
import { loaded } from "./loading.ts";
import {
  apiJson,
  capture,
  E2EProject,
  e2eProject,
  newPage,
  OPENHAWK_URL,
  personOf,
  poll,
  scopedProject,
  waitForStream,
} from "./openhawk.ts";

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const BUSY = "busy-visitor";
const QUIET = "quiet-visitor";
const OTHER = "e2e page layout other";
const MESSAGES = ["first", "second", "third", "fourth"].map(
  (name) => `The ${name} thing broke`,
);
const SHIFTS = "e2eLayoutShifts";
const SUBPIXEL_SHIFT = 0.0001;
const SIZES = {
  desktop: { width: 1440, height: 900 },
  phone: { width: 390, height: 844 },
};

const LAST_DAYS = Array.from({ length: 91 }, (_day, back) =>
  new Date(Date.now() - back * DAY).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }),
);

const ago = (minutes: number) =>
  new Date(Date.now() - minutes * MINUTE).toISOString();

const traits = (visitor: string) => ({
  email: `${visitor}@e2e.test`,
  $browser: "Chrome",
  $os: "Mac OS X",
  $geoip_city_name: "Lisbon",
});

const Issues = Schema.Struct({ results: Schema.Array(Schema.Unknown) });

const IssueIds = Schema.Struct({
  results: Schema.Array(Schema.Struct({ id: Schema.String })),
});

class Seeded extends Context.Service<
  Seeded,
  { readonly browser: Playwright.Browser }
>()("openhawk/tests/page-layout/Seeded") {}

const seeded = Layer.effect(
  Seeded,
  Effect.gen(function* seed() {
    const project = yield* E2EProject;
    yield* scopedProject(OTHER);
    for (let index = 1; index <= 20; index += 1) {
      yield* capture("$pageview", BUSY, ago(index), {
        $set: traits(BUSY),
      });
    }
    yield* capture("$pageview", QUIET, ago(1), { $set: traits(QUIET) });
    for (const [index, value] of MESSAGES.entries()) {
      yield* capture("$exception", QUIET, ago(index + 1), {
        $exception_fingerprint: value,
        $exception_list: [{ type: "TypeError", value }],
      });
    }
    yield* poll(apiJson("/error_tracking/issues/", Issues), ({ results }) => {
      expect(results).toHaveLength(MESSAGES.length);
    });
    yield* waitForStream(project.id);
    const playwright = yield* Playwright.Playwright;
    return { browser: yield* playwright.launchScoped(chromium) };
  }),
).pipe(Layer.provide(Playwright.layer));

const opened = Effect.gen(function* open() {
  const { browser } = yield* Seeded;
  const project = yield* E2EProject;
  const page = yield* newPage.pipe(
    Effect.provideService(Playwright.Browser, browser),
  );
  return { page, home: `${OPENHAWK_URL}/project/${project.id}` };
});

const watchShifts = async (ui: Page) =>
  ui.addInitScript((key) => {
    const seen: number[] = [];
    Reflect.set(window, key, seen);
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        seen.push(Number(Reflect.get(entry, "value")));
      }
    }).observe({ type: "layout-shift", buffered: true });
  }, SHIFTS);

const shifted = async (ui: Page) =>
  Schema.decodeUnknownSync(Schema.Array(Schema.Finite))(
    await ui.evaluate((key): unknown => Reflect.get(window, key), SHIFTS),
  ).reduce((total, shift) => total + shift, 0);

const answerLate = async (ui: Page, url: RegExp, wait: number) =>
  ui.route(url, async (route) => {
    await new Promise((resolve) => {
      setTimeout(resolve, wait);
    });
    await route.continue();
  });

test.describe(() => {
  test.layer(Layer.provideMerge(seeded, e2eProject("e2e-page-layout")))(
    (it) => {
      it.effect("keeps the stack trace in place while an error loads", () =>
        Effect.gen(function* run() {
          const { results } = yield* apiJson(
            "/error_tracking/issues/",
            IssueIds,
          );
          const { page, home } = yield* opened;
          yield* page.use(async (ui) => {
            await ui.setViewportSize(SIZES.desktop);
            const answers = Promise.withResolvers<null>();
            await ui.route(/\/error_tracking\//u, async (route) => {
              await answers.promise;
              await route.continue();
            });
            await ui.goto(`${home}/errors/${results[0]?.id}`);
            const trace = ui.getByRole("heading", { name: "Stack trace" });
            await expect(trace).toBeVisible();
            const before = await trace.boundingBox();
            answers.resolve(null);
            await expect(ui.getByTestId("stack-trace")).toBeVisible();
            expect((await trace.boundingBox())?.y).toBe(before?.y);
          });
        }),
      );

      for (const [device, viewport] of Object.entries(SIZES)) {
        for (const person of [BUSY, QUIET]) {
          it.effect(
            `moves nothing while the page of a ${person} loads on a ${device}`,
            () =>
              Effect.gen(function* run() {
                const found = yield* personOf(person);
                const { page, home } = yield* opened;
                yield* page.use(async (ui) => {
                  await ui.setViewportSize(viewport);
                  await watchShifts(ui);
                  await answerLate(ui, /\/persons\//u, 500);
                  await answerLate(ui, /\/session_recordings/u, 1000);
                  await answerLate(ui, /\/query/u, 2000);
                  await ui.goto(`${home}/people/${found?.id}`);
                  const tabs = ui.getByRole("navigation", { name: "Person" });
                  const events = ui.getByRole("table", { name: "Events" });
                  const seen = ui.getByText(/^First seen /u);
                  await expect(events).toHaveAttribute("aria-busy", "true");
                  await expect(seen).toHaveCount(0);
                  const places = async () =>
                    Promise.all(
                      [tabs, events].map(async (part) => part.boundingBox()),
                    );
                  const before = await places();
                  await expect(seen).toBeVisible();
                  expect(await places()).toMatchObject(
                    before.map((box) => ({ x: box?.x, y: box?.y })),
                  );
                  await expect(
                    ui
                      .getByRole("table", { name: "Events" })
                      .getByRole("cell")
                      .first(),
                  ).toBeVisible();
                  expect(await shifted(ui)).toBeLessThan(SUBPIXEL_SHIFT);
                });
              }),
          );
        }

        it.effect(
          `tells errors of one type apart on a ${device}'s dashboard, in a card as tall as the others`,
          () =>
            Effect.gen(function* run() {
              const { page, home } = yield* opened;
              yield* page.use(async (ui) => {
                await ui.setViewportSize(viewport);
                await ui.goto(home);
                const card = ui.getByRole("article", { name: "Open errors" });
                await Promise.all(
                  MESSAGES.slice(0, 3).map(async (message) =>
                    expect(card.getByText(message)).toBeVisible(),
                  ),
                );
                await expect(
                  card.getByText(/^The .+ thing broke$/u),
                ).toHaveCount(3);
                const other = ui.getByRole("article", {
                  name: "Events per day",
                });
                expect((await card.boundingBox())?.height).toBe(
                  (await other.boundingBox())?.height,
                );
              });
            }),
        );

        it.effect(
          `spaces the days under a chart evenly up to today on a ${device}`,
          () =>
            Effect.gen(function* run() {
              const { page, home } = yield* opened;
              yield* page.use(async (ui) => {
                await ui.setViewportSize(viewport);
                await ui.goto(home);
                const card = ui.getByRole("article", {
                  name: "Events per day",
                });
                const labels = card.locator(
                  ".recharts-xAxis-tick-labels .recharts-cartesian-axis-tick-value",
                );
                const daysShown = async () =>
                  (await labels.allTextContents()).map((label) =>
                    LAST_DAYS.indexOf(label),
                  );
                const pickRange = async (days: number) => {
                  await pickDateRange(ui, `Last ${days} days`);
                  await expect
                    .poll(async () => {
                      const shown = await daysShown();
                      const oldest = shown[0] ?? 0;
                      return {
                        steps: new Set(
                          shown
                            .slice(1)
                            .map((day, at) => (shown[at] ?? 0) - day),
                        ).size,
                        newest: shown.at(-1),
                        fits: oldest > days / 2 && oldest <= days,
                      };
                    })
                    .toEqual({ steps: 1, newest: 0, fits: true });
                };
                await expect(labels.last()).toBeVisible();
                await pickRange(7);
                await pickRange(30);
                await pickRange(90);
              });
            }),
        );
      }

      it.effect("closes the phone menu when you switch projects", () =>
        Effect.gen(function* run() {
          const { page, home } = yield* opened;
          yield* page.use(async (ui) => {
            await ui.setViewportSize(SIZES.phone);
            await ui.goto(home);
            await expect(ui.getByTestId("panel").first()).toBeVisible();
            await loaded(ui);
            await ui.getByRole("button", { name: "Toggle sidebar" }).click();
            const switcher = ui.getByRole("combobox", { name: "Project" });
            await switcher.click();
            await ui.getByRole("option", { name: OTHER }).click();
            await expect(ui).not.toHaveURL(home);
            await expect(switcher).toHaveCount(0);
          });
        }),
      );
    },
  );
});
