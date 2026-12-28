import type { Request } from "@playwright/test";
import { Effect, Layer } from "effect";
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
const SESSION = "e2e-recording-requests";

const element = (
  id: number,
  tagName: string,
  attributes: Readonly<Record<string, string>> = {},
  childNodes: readonly unknown[] = [],
) => ({ type: 2, id, tagName, attributes, childNodes });

const partsOf = (project: string, page: string) => ({
  picture: element(10, "img", { src: `${project}?picture` }),
  background: element(11, "p", {
    style: `background-image: url("${project}?background")`,
  }),
  video: element(12, "video", { src: `${project}?video`, preload: "auto" }),
  frame: element(13, "iframe", { src: `${project}?frame` }),
  framed: element(14, "iframe", {
    srcdoc: `<img src="${project}?framed">`,
  }),
  preload: element(15, "link", {
    rel: "preload",
    as: "fetch",
    crossorigin: "",
    href: `${project}?preload`,
  }),
  prefetch: element(16, "link", {
    rel: "prefetch",
    href: `${project}?prefetch`,
  }),
  prefetchWithCors: element(18, "link", {
    rel: "prefetch",
    crossorigin: "",
    href: `${project}?prefetchWithCors`,
  }),
  prerender: element(19, "link", {
    rel: "prerender",
    href: `${project}?prerender`,
  }),
  page: element(17, "iframe", { src: `${page}?page` }),
});

const recording = (start: number, parts: readonly unknown[]) => [
  {
    type: 4,
    timestamp: start,
    data: { href: "https://shop.test/cart", width: 800, height: 600 },
  },
  {
    type: 2,
    timestamp: start + 1,
    data: {
      initialOffset: { left: 0, top: 0 },
      node: {
        type: 0,
        id: 1,
        childNodes: [
          element(2, "html", {}, [
            element(3, "head"),
            element(4, "body", {}, parts),
          ]),
        ],
      },
    },
  },
  { type: 3, timestamp: start + 9000, data: { source: 1, positions: [] } },
];

test.describe(() => {
  test.layer(
    Layer.provideMerge(
      Playwright.layer,
      e2eProject("e2e-recording-requests", { recording: true }),
    ),
  )((it) => {
    it.effect(
      "a recorded page that points at OpenHawk doesn't read as the person watching",
      () =>
        Effect.gen(function* run() {
          const project = yield* E2EProject;
          const parts = partsOf(
            `${OPENHAWK_URL}/api/projects/${project.id}`,
            `${OPENHAWK_URL}/project/${project.id}`,
          );
          yield* sendSnapshots(
            "recording-requests-visitor",
            SESSION,
            recording(Date.now() - 30 * MINUTE, Object.values(parts)),
          );
          yield* poll(api("/session_recordings/"), ({ text }) => {
            expect(text).toContain(SESSION);
          });
          const playwright = yield* Playwright.Playwright;
          const browser = yield* playwright.launchScoped(chromium);
          const opened = yield* newPage.pipe(
            Effect.provideService(Playwright.Browser, browser),
          );
          yield* opened.use(async (ui) => {
            const answers = new Set<string>();
            const open = new Set<Request>();
            ui.on("request", (request) => open.add(request));
            ui.on("requestfinished", (request) => open.delete(request));
            ui.on("requestfailed", (request) => open.delete(request));
            ui.on("response", (response) => {
              const part = new URL(response.url()).search.slice(1);
              if (part in parts) {
                answers.add(`${part} ${response.status()}`);
              }
            });
            await ui.goto(
              `${OPENHAWK_URL}/project/${project.id}/recordings/${SESSION}`,
            );
            await ui.getByRole("slider", { name: "Seek" }).fill("5000");
            const { prerender: _prerender, ...asking } = parts;
            const refused = new Set(
              Object.keys(asking).map((part) => `${part} 401`),
            );
            await expect.poll(() => answers).toEqual(refused);
            await expect.poll(() => open.size).toBe(0);
            expect(answers).toEqual(refused);
          });
        }),
    );
  });
});
