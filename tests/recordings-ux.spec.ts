import { Context, Effect, Layer } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";

import { markFirstEvent } from "./database.ts";
import {
  api,
  capture,
  E2EProject,
  e2eProject,
  OPENHAWK_URL,
  poll,
  sendSnapshots,
  sendWindowSnapshots,
} from "./openhawk.ts";

const MINUTE = 60 * 1000;
const EMAIL = "rows@e2e.test";
const DISTINCT_ID = "7e1c9a4f2b6d4e80a3f5c1d9b8e2a604";
const SESSION = "e2e-recordings-ux";
const TWO_TABS = "e2e-recordings-ux-tabs";
const FIRST_PAGE = "https://shop.test/cart";
const SECOND_PAGE = "https://shop.test/checkout";
const SECOND_PAGE_AT = 6000;
const LAST_EVENT_AT = 11_600;
const VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
] as const;
const BOTTOM_GUTTER = 48;

const meta = (href: string, timestamp: number) => ({
  type: 4,
  timestamp,
  data: { href, width: 800, height: 600 },
});

const element = (
  id: number,
  tagName: string,
  childNodes: readonly unknown[],
) => ({ type: 2, id, tagName, attributes: {}, childNodes });

const full = (heading: string, timestamp: number) => ({
  type: 2,
  timestamp,
  data: {
    node: {
      type: 0,
      id: 1,
      childNodes: [
        element(2, "html", [
          element(3, "head", []),
          element(4, "body", [
            element(5, "h1", [{ type: 3, id: 6, textContent: heading }]),
          ]),
        ]),
      ],
    },
    initialOffset: { left: 0, top: 0 },
  },
});

const moved = (timestamp: number) => ({
  type: 3,
  timestamp,
  data: { source: 1, positions: [] },
});

const visit = (start: number) => [
  meta(FIRST_PAGE, start),
  full("Cart", start + 1),
  meta(SECOND_PAGE, start + SECOND_PAGE_AT),
  full("Checkout", start + SECOND_PAGE_AT + 1),
  moved(start + LAST_EVENT_AT),
];

const startedTitle = (time: number) =>
  new RegExp(
    `^${new Date(time)
      .toLocaleString("en-US", { timeZone: "UTC" })
      .replaceAll(/\s/gu, String.raw`\s`)}$`,
    "u",
  );

class Browser extends Context.Service<
  Browser,
  { readonly browser: Playwright.Browser }
>()("openhawk/tests/recordings-ux/Browser") {}

class Seeded extends Context.Service<Seeded, { readonly started: number }>()(
  "openhawk/tests/recordings-ux/Seeded",
) {}

const browserLayer = Layer.effect(
  Browser,
  Effect.gen(function* launch() {
    const playwright = yield* Playwright.Playwright;
    return { browser: yield* playwright.launchScoped(chromium) };
  }),
).pipe(Layer.provide(Playwright.layer));

const seeded = Layer.effect(
  Seeded,
  Effect.gen(function* seed() {
    const started = Date.now() - 30 * MINUTE;
    yield* capture("$pageview", DISTINCT_ID, new Date(started).toISOString(), {
      $current_url: FIRST_PAGE,
      $set: { email: EMAIL },
    });
    yield* sendSnapshots(DISTINCT_ID, SESSION, visit(started));
    for (const tab of ["one", "two"]) {
      yield* sendWindowSnapshots(
        DISTINCT_ID,
        TWO_TABS,
        `${TWO_TABS}-${tab}`,
        visit(started - 10 * MINUTE),
      );
    }
    yield* poll(api("/persons/"), ({ text }) => {
      expect(text).toContain(EMAIL);
    });
    yield* poll(api("/session_recordings/"), ({ text }) => {
      expect(text).toContain(SESSION);
      expect(text).toContain(TWO_TABS);
    });
    return { started };
  }),
);

const openPage = (viewport: (typeof VIEWPORTS)[number]) =>
  Effect.gen(function* open() {
    const { browser } = yield* Browser;
    return yield* Effect.acquireRelease(
      browser.newPage({
        locale: "en-US",
        timezoneId: "UTC",
        viewport,
        permissions: ["local-network-access"],
      }),
      (opened) => Effect.ignore(opened.close),
    );
  });

const openRecording = (session: string, viewport: (typeof VIEWPORTS)[number]) =>
  Effect.gen(function* openReplay() {
    const project = yield* E2EProject;
    const page = yield* openPage(viewport);
    const thrown: string[] = [];
    yield* page.use(async (ui) => {
      ui.on("pageerror", (error) => {
        thrown.push(error.message);
      });
    });
    yield* page.goto(
      `${OPENHAWK_URL}/project/${project.id}/recordings/${session}`,
    );
    yield* page.use(async (ui) => {
      await expect(ui.getByRole("button", { name: "Play" })).toBeEnabled();
      await ui.getByRole("heading", { level: 1 }).click();
    });
    return { page, thrown };
  });

const seconds = (text: string) => {
  const [minutes = "0", rest = "0"] = text.split(":");
  return Number(minutes) * 60 + Number(rest);
};

const [SMALL] = VIEWPORTS;

test.describe(() => {
  test.layer(
    Layer.provideMerge(
      Layer.merge(seeded, browserLayer),
      e2eProject("e2e-recordings-ux", { recording: true }),
    ),
  )((it) => {
    it.effect(
      "the recordings list names the person first, the page second, and says how long ago it started",
      () =>
        Effect.gen(function* run() {
          const project = yield* E2EProject;
          const { started } = yield* Seeded;
          const page = yield* openPage(SMALL);
          yield* page.goto(`${OPENHAWK_URL}/project/${project.id}/recordings`);
          yield* page.use(async (ui) => {
            const table = ui.getByRole("table", { name: "Recordings" });
            await expect(
              table.getByRole("columnheader", { name: "Console errors" }),
            ).toBeVisible();
            const rows = table.getByRole("row").filter({ hasText: EMAIL });
            await expect(rows).toHaveCount(2);
            const first = rows.first();
            const person = await first
              .getByText(EMAIL, { exact: true })
              .boundingBox();
            const path = await first
              .getByText(new URL(FIRST_PAGE).pathname, { exact: true })
              .boundingBox();
            expect(person !== null && path !== null && person.y < path.y).toBe(
              true,
            );
            const elapsed = Math.floor((Date.now() - started) / MINUTE);
            const time = first.locator("time");
            await expect(time).toHaveText(
              new RegExp(`^(${elapsed}|${elapsed + 1}) minutes ago$`, "u"),
            );
            await expect(time).toHaveAttribute("title", startedTitle(started));
          });
        }),
    );

    it.effect("the recording's person links to their page", () =>
      Effect.gen(function* run() {
        const { page } = yield* openRecording(SESSION, SMALL);
        yield* page.use(async (ui) => {
          await ui.locator("header").getByRole("link", { name: EMAIL }).click();
          await expect(ui).toHaveURL(/\/people\/[\da-f-]{36}$/u);
          await expect(ui.getByRole("heading", { name: EMAIL })).toBeVisible();
        });
      }),
    );

    it.effect(
      "the header and the player give the same length for a recording",
      () =>
        Effect.gen(function* run() {
          const { page } = yield* openRecording(SESSION, SMALL);
          yield* page.use(async (ui) => {
            const clock = ui
              .getByTestId("recording-player")
              .getByText(/^\d+:\d\d \/ \d+:\d\d$/u);
            const total = (await clock.innerText()).split(" / ")[1] ?? "";
            const header = await ui
              .locator("header")
              .getByText(/^\d+s$/u)
              .innerText();
            expect(Number.parseInt(header, 10)).toBe(seconds(total));
            expect(seconds(total)).toBe(Math.floor(LAST_EVENT_AT / 1000));
          });
        }),
    );

    it.effect(
      "the keyboard plays, pauses, skips and goes full screen, and the player shows the page being replayed",
      () =>
        Effect.gen(function* run() {
          const { page, thrown } = yield* openRecording(SESSION, SMALL);
          yield* page.use(async (ui) => {
            const player = ui.getByTestId("recording-player");
            const replayed = player.frameLocator(".replayer-wrapper iframe");
            const clock = player.getByText(/^\d+:\d\d \/ \d+:\d\d$/u);
            await expect(player.getByText(FIRST_PAGE)).toBeVisible();
            await expect(
              replayed.getByRole("heading", { name: "Cart" }),
            ).toBeVisible();
            await ui.keyboard.press("ArrowRight");
            await expect(clock).toHaveText(/^0:05 \//u);
            await ui.keyboard.press("ArrowRight");
            await expect(clock).toHaveText(/^0:10 \//u);
            await expect(player.getByText(SECOND_PAGE)).toBeVisible();
            await expect(
              replayed.getByRole("heading", { name: "Checkout" }),
            ).toBeVisible();
            await ui.keyboard.press("ArrowLeft");
            await expect(clock).toHaveText(/^0:05 \//u);
            await expect(player.getByText(FIRST_PAGE)).toBeVisible();
            await ui.keyboard.press("ArrowLeft");
            await expect(clock).toHaveText(/^0:00 \//u);
            await ui.keyboard.press("Space");
            await expect(
              ui.getByRole("button", { name: "Pause" }),
            ).toBeVisible();
            await expect(clock).not.toHaveText(/^0:00 \//u);
            await ui.keyboard.press("Space");
            await expect(
              ui.getByRole("button", { name: "Play" }),
            ).toBeVisible();
            await ui.keyboard.press("f");
            await expect
              .poll(() =>
                player.evaluate(
                  (shell) => document.fullscreenElement === shell,
                ),
              )
              .toBe(true);
            await ui.keyboard.press("f");
            await expect
              .poll(() =>
                ui.evaluate(() => document.fullscreenElement === null),
              )
              .toBe(true);
          });
          expect(thrown).toEqual([]);
        }),
    );

    it.effect(
      "the player fills the window below the page title, with one tab or several",
      () =>
        Effect.gen(function* run() {
          for (const viewport of VIEWPORTS) {
            for (const session of [SESSION, TWO_TABS]) {
              const { page } = yield* openRecording(session, viewport);
              yield* page.use(async (ui) => {
                const shell = await ui
                  .getByTestId("recording-player")
                  .boundingBox();
                const stage = await ui
                  .getByTestId("replay-frame")
                  .boundingBox();
                const bottom = (shell?.y ?? 0) + (shell?.height ?? 0);
                expect(bottom).toBeLessThanOrEqual(viewport.height);
                expect(viewport.height - bottom).toBeLessThanOrEqual(
                  BOTTOM_GUTTER,
                );
                expect(stage?.height ?? 0).toBeGreaterThanOrEqual(
                  viewport.height / 2,
                );
              });
              yield* page.close;
            }
          }
        }),
    );

    it.effect("the recordings list loads as an empty table", () =>
      Effect.gen(function* run() {
        const project = yield* E2EProject;
        const page = yield* openPage(SMALL);
        yield* page.goto(`${OPENHAWK_URL}/project/${project.id}/settings`);
        yield* page.use(async (ui) => {
          await expect(
            ui.getByRole("heading", { level: 1, name: "Settings" }),
          ).toBeVisible();
          const held = Promise.withResolvers<void>();
          await ui.route(
            (url) => url.pathname.includes("/session_recordings"),
            async (route) => {
              await held.promise;
              await route.fallback();
            },
          );
          await ui
            .getByRole("navigation")
            .getByRole("link", { name: "Recordings" })
            .click();
          const table = ui.getByRole("table", { name: "Recordings" });
          await expect(table).toHaveAttribute("aria-busy", "true");
          await expect(
            table.getByRole("columnheader", { name: "Started" }),
          ).toBeVisible();
          held.resolve();
          await expect(table).toContainText(EMAIL);
        });
      }),
    );
  });

  test.layer(Layer.provideMerge(browserLayer, e2eProject("e2e-recording-off")))(
    (it) => {
      it.effect(
        "with session recording off, console logs wait for it and the empty recordings page offers the switch",
        () =>
          Effect.gen(function* run() {
            const project = yield* E2EProject;
            const page = yield* openPage(SMALL);
            yield* markFirstEvent(project.id);
            yield* page.goto(
              `${OPENHAWK_URL}/project/${project.id}/recordings`,
            );
            yield* page.use(async (ui) => {
              const recording = ui.getByRole("switch", {
                name: "Session recording",
              });
              const consoleLogs = ui.getByRole("switch", {
                name: "Console logs",
              });
              const needsRecording = ui.getByText("Needs session recording.");
              const open = async (name: string) => {
                await ui.getByRole("link", { name, exact: true }).click();
              };
              await expect(
                ui.getByText("Session recording is off for this project"),
              ).toBeVisible();
              await expect(ui.getByRole("search")).toHaveCount(0);
              await open("Settings");
              await expect(needsRecording).toBeVisible();
              await expect(consoleLogs).toBeDisabled();
              await open("Recordings");
              await recording.click();
              await expect(
                ui.getByRole("heading", { name: "No recordings yet" }),
              ).toBeVisible();
              await expect(recording).toHaveCount(0);
              await expect(ui.getByRole("search")).toHaveCount(0);
              await open("Settings");
              await expect(consoleLogs).toBeEnabled();
              await expect(needsRecording).toHaveCount(0);
            });
          }),
      );
    },
  );
});
