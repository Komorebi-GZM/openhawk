import type { Locator, Page } from "@playwright/test";
import { Context, Effect, Layer, Schema } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect } from "effect-playwright/test";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { PostHog } from "posthog-node";

import { loaded, LOADING } from "./loading.ts";
import {
  apiJson,
  E2EProject,
  OPENHAWK_URL,
  newPage,
  poll,
  scopedProject,
  waitForStream,
} from "./openhawk.ts";

const PEOPLE = 30;
export const OTHER_PROJECT = "e2e navigation other";
export const OTHER_DASHBOARD = "Second board";
const SESSION = "e2e-navigation-session";
const QUIET_MS = 600;
export const MARKS = "e2eNavigationMarks";
export const userId = (index: number) =>
  `nav-user-${String(index).padStart(2, "0")}`;

export class Seeded extends Context.Service<
  Seeded,
  { readonly browser: Playwright.Browser; readonly other: number }
>()("openhawk/tests/navigation/Seeded") {}

const Persons = Schema.Struct({ results: Schema.Array(Schema.Unknown) });
const Issues = Schema.Struct({ results: Schema.Array(Schema.Unknown) });

const send = (request: HttpClientRequest.HttpClientRequest) =>
  HttpClient.execute(request).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
  );

const recording = (token: string) => {
  const start = Date.now() - 60_000;
  return send(
    HttpClientRequest.post(`${OPENHAWK_URL}/s/`).pipe(
      HttpClientRequest.bodyJsonUnsafe([
        {
          event: "$snapshot",
          distinct_id: userId(1),
          properties: {
            token,
            $session_id: SESSION,
            $window_id: "e2e-navigation-window",
            $snapshot_data: [
              {
                type: 4,
                timestamp: start,
                data: { href: "https://shop.test/", width: 800, height: 600 },
              },
              {
                type: 2,
                timestamp: start + 1,
                data: {
                  node: { type: 0, id: 1, childNodes: [] },
                  initialOffset: { left: 0, top: 0 },
                },
              },
              {
                type: 3,
                timestamp: start + 2000,
                data: { source: 1, positions: [] },
              },
            ],
          },
        },
      ]),
    ),
  );
};

const secondDashboard = Effect.gen(function* create() {
  const project = yield* E2EProject;
  yield* send(
    HttpClientRequest.post(
      `${OPENHAWK_URL}/api/projects/${project.id}/dashboards`,
    ).pipe(
      HttpClientRequest.bearerToken(project.apiKey),
      HttpClientRequest.bodyJsonUnsafe({ name: OTHER_DASHBOARD }),
    ),
  );
});

export const seeded = Layer.effect(
  Seeded,
  Effect.gen(function* seed() {
    const project = yield* E2EProject;
    const other = yield* scopedProject(OTHER_PROJECT);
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
    posthog.captureException(new TypeError("Navigation e2e"), {
      distinctId: userId(1),
    });
    yield* Effect.promise(async () => posthog.shutdown());
    yield* recording(project.token);
    yield* secondDashboard;
    yield* poll(apiJson("/persons/?limit=100", Persons), ({ results }) => {
      expect(results).toHaveLength(PEOPLE);
    });
    yield* poll(apiJson("/error_tracking/issues/", Issues), ({ results }) => {
      expect(results).toHaveLength(1);
    });
    yield* poll(apiJson("/session_recordings/", Issues), ({ results }) => {
      expect(results).toHaveLength(1);
    });
    yield* waitForStream(project.id);
    const playwright = yield* Playwright.Playwright;
    return {
      browser: yield* playwright.launchScoped(chromium),
      other: other.id,
    };
  }),
).pipe(Layer.provide(Playwright.layer));

const isData = (url: string, kind: string) =>
  url.startsWith(OPENHAWK_URL) && (kind === "fetch" || kind === "xhr");

export interface Network {
  readonly sent: string[];
  readonly quiet: () => Promise<void>;
  readonly since: (mark: number) => readonly string[];
}

const watchNetwork = (ui: Page): Network => {
  const sent: string[] = [];
  let open = 0;
  let last = Date.now();
  ui.on("request", (request) => {
    if (isData(request.url(), request.resourceType())) {
      sent.push(`${request.method()} ${new URL(request.url()).pathname}`);
      open += 1;
      last = Date.now();
    }
  });
  const done = (request: { url: () => string; resourceType: () => string }) => {
    if (isData(request.url(), request.resourceType())) {
      open -= 1;
      last = Date.now();
    }
  };
  ui.on("requestfinished", done);
  ui.on("requestfailed", done);
  return {
    sent,
    quiet: async () => {
      await expect
        .poll(() => open === 0 && Date.now() - last >= QUIET_MS, {
          timeout: 30_000,
          intervals: [100],
        })
        .toBe(true);
    },
    since: (mark) => sent.slice(mark),
  };
};

export const collectGarbage = async (ui: Page) => {
  const session = await ui.context().newCDPSession(ui);
  await session.send("HeapProfiler.collectGarbage");
  await session.detach();
};

export const marks = async (ui: Page) =>
  Schema.decodeUnknownSync(Schema.Array(Schema.String))(
    await ui.evaluate((key): unknown => Reflect.get(window, key), MARKS),
  );

export const watchLoading = async (ui: Page) => {
  await ui.evaluate(
    ([selector, key]) => {
      const seen: string[] = [];
      Reflect.set(window, key, seen);
      new MutationObserver((_records, observer) => {
        if (document.querySelector(selector) !== null) {
          seen.push("loading");
          observer.disconnect();
        }
      }).observe(document, {
        subtree: true,
        childList: true,
        attributes: true,
      });
    },
    [LOADING, MARKS] as const,
  );
};

export const sawLoading = async (ui: Page) =>
  (await marks(ui)).includes("loading");

export const openApp = (path: string) =>
  Effect.gen(function* open() {
    const { browser } = yield* Seeded;
    const project = yield* E2EProject;
    const page = yield* newPage.pipe(
      Effect.provideService(Playwright.Browser, browser),
    );
    const network = yield* page.use(async (ui) => watchNetwork(ui));
    yield* page.goto(`${OPENHAWK_URL}/project/${project.id}${path}`);
    yield* page.use(loaded);
    return { page, network, base: `${OPENHAWK_URL}/project/${project.id}` };
  });

const coverPageOnClick = async (ui: Page) => {
  await ui.evaluate(() => {
    window.addEventListener(
      "click",
      () => {
        const cover = document.createElement("div");
        cover.style.cssText = "position:fixed;inset:0;z-index:2147483647";
        document.documentElement.insertAdjacentElement("beforeend", cover);
      },
      { capture: true, once: true },
    );
  });
};

export const warmClick = async (
  ui: Page,
  network: Network,
  surface: Locator,
  arrived: Locator,
) => {
  await network.quiet();
  const before = network.sent.length;
  await surface.hover();
  await expect
    .poll(() => network.since(before).length, { timeout: 5000 })
    .toBeGreaterThan(0);
  await network.quiet();
  await collectGarbage(ui);
  await watchLoading(ui);
  const clicked = network.sent.length;
  await coverPageOnClick(ui);
  await surface.click();
  await expect(arrived).toBeVisible({ timeout: 5000 });
  await network.quiet();
  expect(network.since(clicked)).toEqual([]);
  expect(await sawLoading(ui)).toBe(false);
};
