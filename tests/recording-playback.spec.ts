import { Context, Effect, Layer } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";

import {
  api,
  E2EProject,
  e2eProject,
  newPage,
  OPENHAWK_URL,
  poll,
  sendSnapshots,
} from "./openhawk.ts";

const MINUTE = 60 * 1000;
const SESSION = "e2e-recording-playback";
const LINKED = "eac04260-b94d-47e6-bf3f-dcb874e5cebf";
const BODY = 4;
const PLAYER_CODE = /rrweb_replay\.js/u;

const marks = (name: string) => ({
  src: "data:,x",
  onerror: `(top.scriptsRun ??= []).push("${name}")`,
});

const element = (
  id: number,
  tagName: string,
  attributes: Readonly<Record<string, string>> = {},
  childNodes: readonly unknown[] = [],
) => ({ type: 2, id, tagName, attributes, childNodes });

const page = (timestamp: number, heading: string) => ({
  type: 2,
  timestamp,
  data: {
    initialOffset: { left: 0, top: 0 },
    node: {
      type: 0,
      id: 1,
      childNodes: [
        element(2, "html", {}, [
          element(3, "head"),
          element(BODY, "body", {}, [
            element(5, "h1", {}, [{ type: 3, id: 6, textContent: heading }]),
            element(7, "img", marks(`${heading} snapshot`)),
            element(8, "iframe", {
              srcdoc: `<script>(top.scriptsRun ??= []).push("${heading} frame")</script>`,
              sandbox: "allow-scripts allow-same-origin",
            }),
          ]),
        ]),
      ],
    },
  },
});

const added = (timestamp: number, ...adds: readonly unknown[]) => ({
  type: 3,
  timestamp,
  data: { source: 0, texts: [], attributes: [], removes: [], adds },
});

const add = (
  node: object,
  place: {
    readonly parentId?: number;
    readonly previousId?: number | null;
    readonly nextId?: number | null;
  } = {},
) => ({ parentId: BODY, previousId: null, nextId: null, ...place, node });

const changes = (timestamp: number, heading: string) => [
  added(
    timestamp,
    add(element(20, "h2", {}, [])),
    add(
      { type: 3, id: 21, textContent: `${heading} changed` },
      { parentId: 20 },
    ),
    add(element(22, "img", marks(`${heading} attached`))),
    add(element(23, "img", marks(`${heading} missing previous`)), {
      previousId: -1,
    }),
    add(element(24, "img", marks(`${heading} missing next`)), { nextId: -1 }),
    add(element(25, "div"), { previousId: -1 }),
    add(element(26, "img"), { previousId: -1 }),
    add({ ...element(27, "div"), isShadowHost: true }, { previousId: -1 }),
  ),
  added(
    timestamp + 100,
    add(element(30, "img", marks(`${heading} nested`)), { parentId: 25 }),
    add(
      { ...element(31, "img", marks(`${heading} shadow`)), isShadow: true },
      { parentId: 27 },
    ),
  ),
  {
    type: 3,
    timestamp: timestamp + 200,
    data: {
      source: 0,
      texts: [],
      removes: [],
      adds: [],
      attributes: [{ id: 26, attributes: marks(`${heading} attribute`) }],
    },
  },
];

const recording = (start: number) => [
  {
    type: 4,
    timestamp: start,
    data: { href: "https://shop.test/cart", width: 800, height: 600 },
  },
  page(start + 1, "Cart"),
  ...changes(start + 2000, "Cart"),
  page(start + 6000, "Checkout"),
  ...changes(start + 7000, "Checkout"),
  added(
    start + 12_000,
    add(element(40, "h3")),
    add({ type: 3, id: 41, textContent: "Paid" }, { parentId: 40 }),
  ),
];

class Seeded extends Context.Service<
  Seeded,
  { readonly browser: Playwright.Browser }
>()("openhawk/tests/recording-playback/Seeded") {}

const seeded = Layer.effect(
  Seeded,
  Effect.gen(function* seed() {
    yield* sendSnapshots(
      "recording-playback-visitor",
      SESSION,
      recording(Date.now() - 30 * MINUTE),
    );
    yield* sendSnapshots(
      "recording-playback-visitor",
      LINKED,
      recording(Date.now() - 20 * MINUTE),
    );
    yield* poll(api("/session_recordings/"), ({ text }) => {
      expect(text).toContain(SESSION);
      expect(text).toContain(LINKED);
    });
    const playwright = yield* Playwright.Playwright;
    return { browser: yield* playwright.launchScoped(chromium) };
  }),
).pipe(Layer.provide(Playwright.layer));

test.describe(() => {
  test.layer(
    Layer.provideMerge(
      seeded,
      e2eProject("e2e-recording-playback", { recording: true }),
    ),
  )((it) => {
    it.effect(
      "playing a recording and seeking both ways runs none of its scripts",
      () =>
        Effect.gen(function* run() {
          const { browser } = yield* Seeded;
          const project = yield* E2EProject;
          const opened = yield* newPage.pipe(
            Effect.provideService(Playwright.Browser, browser),
          );
          yield* opened.goto(
            `${OPENHAWK_URL}/project/${project.id}/recordings/${SESSION}`,
          );
          yield* opened.use(async (ui) => {
            const replayed = ui.frameLocator(".replayer-wrapper iframe");
            const seek = ui.getByRole("slider", { name: "Seek" });
            const shows = async (heading: string) => {
              await expect(
                replayed.getByRole("heading", { name: heading, exact: true }),
              ).toBeVisible();
              const scriptsRun = await ui.evaluate(
                async (): Promise<unknown> => {
                  await new Promise((resolve) => {
                    const image = new Image();
                    image.addEventListener("error", resolve);
                    image.src = "data:,x";
                  });
                  const ran: unknown = Reflect.get(globalThis, "scriptsRun");
                  return ran ?? [];
                },
              );
              expect(scriptsRun).toEqual([]);
            };
            await expect(
              ui.getByRole("button", { name: "Play" }),
            ).toBeEnabled();
            await shows("Cart");
            await seek.fill("4000");
            await shows("Cart changed");
            await seek.fill("10000");
            await shows("Checkout changed");
            await seek.fill("1000");
            await shows("Cart");
            await ui.getByRole("button", { name: "Play" }).click();
            await shows("Cart changed");
            await seek.fill("9000");
            await shows("Checkout changed");
            await seek.fill("3000");
            await shows("Cart changed");
            await expect(ui).toHaveURL(
              new RegExp(`/recordings/${SESSION}$`, "u"),
            );
          });
        }),
    );

    it.effect("seeking shows what changed at that very moment", () =>
      Effect.gen(function* run() {
        const { browser } = yield* Seeded;
        const project = yield* E2EProject;
        const opened = yield* newPage.pipe(
          Effect.provideService(Playwright.Browser, browser),
        );
        yield* opened.use(async (ui) => {
          await ui.goto(
            `${OPENHAWK_URL}/project/${project.id}/recordings/${SESSION}`,
          );
          const replayed = ui.frameLocator(".replayer-wrapper iframe");
          const heading = (name: string) =>
            replayed.getByRole("heading", { name, exact: true });
          const seek = ui.getByRole("slider", { name: "Seek" });
          await expect(ui.getByRole("button", { name: "Play" })).toBeEnabled();
          await seek.fill("6000");
          await expect(heading("Checkout")).toBeVisible();
          await seek.press("End");
          await expect(heading("Paid")).toBeVisible();
          await expect(seek).toHaveValue("12000");
          await seek.fill("6000");
          await expect(heading("Checkout")).toBeVisible();
          await expect(heading("Paid")).toBeHidden();
          await expect(seek).toHaveValue("6000");
        });
      }),
    );

    it.effect("plays at the speed chosen while the player loads", () =>
      Effect.gen(function* run() {
        const { browser } = yield* Seeded;
        const project = yield* E2EProject;
        const opened = yield* newPage.pipe(
          Effect.provideService(Playwright.Browser, browser),
        );
        yield* opened.use(async (ui) => {
          const { promise: chosen, resolve: choose } =
            Promise.withResolvers<null>();
          await ui.route(PLAYER_CODE, async (route) => {
            await chosen;
            await route.continue();
          });
          await ui.goto(
            `${OPENHAWK_URL}/project/${project.id}/recordings/${SESSION}`,
          );
          const play = ui.getByRole("button", { name: "Play" });
          const speed = ui.getByRole("radio", { name: "8x" });
          await speed.click();
          await expect(play).toBeDisabled();
          choose(null);
          await play.click();
          await expect(ui.getByRole("slider", { name: "Seek" })).toHaveValue(
            "12000",
            { timeout: 6000 },
          );
        });
      }),
    );

    it.effect("loads a recording once from a link in capitals", () =>
      Effect.gen(function* run() {
        const { browser } = yield* Seeded;
        const project = yield* E2EProject;
        const opened = yield* newPage.pipe(
          Effect.provideService(Playwright.Browser, browser),
        );
        yield* opened.use(async (ui) => {
          const loaded: string[] = [];
          ui.on("request", (request) => {
            const url = new URL(request.url());
            if (url.pathname.toLowerCase().includes(`/${LINKED}/`)) {
              loaded.push(`${url.pathname}${url.search}`.toLowerCase());
            }
          });
          await ui.goto(
            `${OPENHAWK_URL}/project/${project.id}/recordings/${LINKED.toUpperCase()}`,
          );
          await expect(ui.getByRole("button", { name: "Play" })).toBeEnabled();
          expect(loaded.some((url) => url.includes("blob"))).toBe(true);
          expect(loaded).toEqual([...new Set(loaded)]);
        });
      }),
    );

    it.effect(
      "blames the player, not the recording, when its code can't load",
      () =>
        Effect.gen(function* run() {
          const { browser } = yield* Seeded;
          const project = yield* E2EProject;
          const opened = yield* newPage.pipe(
            Effect.provideService(Playwright.Browser, browser),
          );
          yield* opened.use(async (ui) => {
            const reported: string[] = [];
            ui.on("pageerror", ({ message }) => reported.push(message));
            await ui.route(PLAYER_CODE, (route) => route.abort());
            await ui.goto(
              `${OPENHAWK_URL}/project/${project.id}/recordings/${SESSION}`,
            );
            await expect(
              ui.getByText(
                "The player couldn't load. Reload the page to try again.",
              ),
            ).toBeVisible();
            await expect(
              ui.getByText("This recording can't play."),
            ).toBeHidden();
            expect(reported).toEqual([
              expect.stringContaining("dynamically imported module"),
            ]);
          });
        }),
    );
  });
});
