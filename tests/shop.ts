import { Effect, Schema } from "effect";
import type { Playwright } from "effect-playwright";
import { expect } from "effect-playwright/test";

import {
  api,
  apiJson,
  E2EProject,
  OPENHAWK_URL,
  lakeRows,
  poll,
  posthogJs,
  readText,
} from "./openhawk.ts";

export const SHOP = "http://shop.localhost:4173";

export const openShop = Effect.fn("openShop")(function* openShop(
  page: Playwright.Page,
  path: string,
  bundle: string,
  options: Readonly<Record<string, string>> = {},
  release?: string,
) {
  const project = yield* E2EProject;
  const shopHtml = yield* readText(
    new URL("fixtures/shop.html", import.meta.url),
  );
  const script = yield* posthogJs(bundle, release);
  yield* page.use((native) =>
    native.route(`${SHOP}/**`, async (route) => {
      const { pathname } = new URL(route.request().url());
      await (pathname === "/posthog.js"
        ? route.fulfill({ body: script, contentType: "text/javascript" })
        : route.fulfill({ body: shopHtml, contentType: "text/html" }));
    }),
  );
  const params = new URLSearchParams({
    ...options,
    token: project.token,
    host: OPENHAWK_URL,
  });
  yield* page.goto(`${SHOP}${path}?${params.toString()}`);
  yield* poll(page.evaluate("typeof posthog.get_session_id"), (type) => {
    expect(type).toBe("function");
  });
});

export const inPage = (page: Playwright.Page, expression: string) =>
  Effect.flatMap(
    page.evaluate(expression),
    Schema.decodeUnknownEffect(Schema.String),
  );

export const eventCount = (condition: string) =>
  Effect.map(
    lakeRows(`select count() as count from events where ${condition}`),
    (found) => Number(found[0]?.["count"] ?? 0),
  );

export const staticUrl = (href: string) => {
  const url = new URL(href);
  return url.origin === OPENHAWK_URL && url.pathname.startsWith("/static/")
    ? `${url.pathname}${url.search}`
    : undefined;
};

export const recorderStarted = (page: Playwright.Page) =>
  poll(page.evaluate("posthog.sessionRecordingStarted()"), (started) => {
    expect(started).toBe(true);
  });

export const recordingStatus = (sessionId: string) =>
  Effect.map(api(`/session_recordings/${sessionId}`), ({ status }) => status);

const Sources = Schema.Struct({ sources: Schema.Array(Schema.Unknown) });

export const recorded = (sessionId: string) =>
  Effect.gen(function* readRecording() {
    if ((yield* api(`/session_recordings/${sessionId}`)).status !== 200) {
      return "";
    }
    const { sources } = yield* apiJson(
      `/session_recordings/${sessionId}/snapshots`,
      Sources,
    );
    if (sources.length === 0) {
      return "";
    }
    const blocks = yield* api(
      `/session_recordings/${sessionId}/snapshots?source=blob_v2&start_blob_key=0&end_blob_key=${sources.length - 1}`,
    );
    return blocks.text;
  });
