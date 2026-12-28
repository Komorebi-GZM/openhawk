import { createServer } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import type { Request } from "@playwright/test";
import { Effect, Layer, Ref } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";
import {
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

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
const SESSION = "e2e-recording-referrer";
const MOBILE_SESSION = "e2e-recording-referrer-mobile";
const SENT = [
  "image",
  "styles",
  "background",
  "framed",
  "nested",
  "shadow",
  "modifier",
  "later",
  "listed",
  "listed-frame",
  "escaped",
  "encoded",
  "encoded-styles",
  "unfinished",
  "marked",
  "renamed",
] as const;
const BROKEN = ["halves", "joined", "retyped"] as const;
type Picture = (typeof SENT)[number] | (typeof BROKEN)[number];

const element = (
  id: number,
  tagName: string,
  attributes: Readonly<Record<string, unknown>> = {},
  childNodes: readonly unknown[] = [],
) => ({ type: 2, id, tagName, attributes, childNodes });

const text = (id: number, textContent: string) => ({
  type: 3,
  id,
  textContent,
});

const mutation = (timestamp: number, changes: object) => ({
  type: 3,
  timestamp,
  data: {
    source: 0,
    texts: [],
    removes: [],
    adds: [],
    attributes: [],
    ...changes,
  },
});

const added = (parentId: number, node: object) => ({
  adds: [{ parentId, nextId: null, node }],
});

const recording = (start: number, other: string) => {
  const from = (name: Picture) => `${other}/${name}`;
  const opening = (name: Picture) =>
    `#${name} { background-image: url("${from(name)}" referrer-po`;
  const ending = "licy(unsafe-url)) }";
  return [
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
              element(3, "head", {}, [
                element(4, "meta", { name: "Referrer", content: "unsafe-url" }),
                element(5, "link", {
                  rel: "stylesheet",
                  href: from("styles"),
                  referrerpolicy: "unsafe-url",
                }),
                element(19, "meta", { content: "unsafe-url" }),
                element(20, "style", {}, [
                  text(21, opening("halves")),
                  text(22, ending),
                ]),
                element(
                  23,
                  "style",
                  { _cssText: `${opening("marked")}/* rr_split */${ending}` },
                  [text(24, ""), text(25, "")],
                ),
                element(26, "style"),
                element(27, "style", {}, [text(28, ""), text(29, ending)]),
              ]),
              element(6, "body", {}, [
                element(7, "h1", {}, [text(8, "Cart")]),
                element(9, "img", {
                  src: from("image"),
                  referrerPolicy: "unsafe-url",
                }),
                element(10, "p", {
                  style: `background-image: url("${from("background")}")`,
                }),
                element(11, "iframe", {
                  srcdoc: `<meta name="referrer" content="unsafe-url"><img src="${from("framed")}"><iframe srcdoc='<meta name="referrer" content="unsafe-url"><img src="${from("nested")}">'></iframe><div><template shadowrootmode="open"><img referrerpolicy="unsafe-url" src="${from("shadow")}"></template></div>`,
                }),
                element(12, "img"),
                element(13, "p", {
                  style: `background-image: url("${from("modifier")}" referrer-policy(unsafe-url))`,
                }),
                element(14, "img", {
                  src: from("listed"),
                  referrerpolicy: ["unsafe-url"],
                }),
                element(15, "iframe", {
                  srcdoc: [
                    `<img referrerpolicy="unsafe-url" src="${from("listed-frame")}">`,
                  ],
                }),
                element(16, "p", {
                  style: String.raw`background-image: url("${from("escaped")}" ref\65 rrer-policy(unsafe-url))`,
                }),
                element(17, "iframe", {
                  srcdoc: `<p style='background-image: url("${from("encoded")}" referrer-policy&#40;unsafe-url))'></p><svg><style>b { background-image: url("${from("encoded-styles")}" &#114;eferrer-policy(unsafe-url)) }</style></svg><b></b>`,
                }),
                element(18, "p", {
                  style: `background-image: url("${from("unfinished")}" referrer-policy(unsafe-url`,
                }),
                ...["marked", ...BROKEN].map((name, index) =>
                  element(30 + index, "p", { id: name }),
                ),
              ]),
            ]),
          ],
        },
      },
    },
    mutation(start + 1000, {
      attributes: [
        {
          id: 12,
          attributes: { referrerpolicy: "unsafe-url", src: from("later") },
        },
      ],
    }),
    mutation(start + 1100, added(26, text(34, opening("joined")))),
    mutation(start + 1200, added(26, text(35, ending))),
    mutation(start + 1300, { texts: [{ id: 28, value: opening("retyped") }] }),
    mutation(start + 1400, {
      attributes: [
        { id: 19, tagName: "div", attributes: { name: "referrer" } },
      ],
    }),
    mutation(
      start + 1500,
      added(6, element(36, "img", { src: from("renamed") })),
    ),
    { type: 3, timestamp: start + 9000, data: { source: 1, positions: [] } },
  ];
};

const mobileRecording = (start: number, other: string) => {
  const image = `data:image/png,'), url('${other}/mobile' referrer-po\nlicy(unsafe-url)), url('data:image/png,`;
  const size = { x: 0, y: 0, width: 400, height: 600 };
  return [
    { type: 4, timestamp: start, data: { href: "shop.Cart", ...size } },
    {
      type: 2,
      timestamp: start + 1,
      data: {
        initialOffset: { left: 0, top: 0 },
        wireframes: [
          { id: 20, type: "div", ...size, style: { backgroundImage: image } },
        ],
      },
    },
    { type: 3, timestamp: start + 9000, data: { source: 1, positions: [] } },
  ];
};

const otherSite = Effect.gen(function* () {
  const seen = yield* Ref.make<ReadonlySet<string>>(new Set());
  const server = yield* Layer.build(
    HttpRouter.serve(
      HttpRouter.add(
        "GET",
        "*",
        Effect.gen(function* () {
          const { url, headers } = yield* HttpServerRequest.HttpServerRequest;
          yield* Ref.update(seen, (all) =>
            new Set(all).add(`${url.slice(1)} ${headers["referer"] ?? "none"}`),
          );
          return HttpServerResponse.empty({ status: 404 });
        }),
      ),
      { disableLogger: true, disableListenLog: true },
    ).pipe(
      Layer.provideMerge(
        NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" }),
      ),
    ),
  );
  const origin = yield* HttpServer.addressFormattedWith(Effect.succeed).pipe(
    Effect.provide(server),
  );
  return { origin, seen: Ref.get(seen) };
});

test.describe(() => {
  test.layer(
    Layer.provideMerge(
      Playwright.layer,
      e2eProject("e2e-recording-referrer", { recording: true }),
    ),
  )((it) => {
    it.effect(
      "playing a recording loads its pictures and styles without saying where it is watched",
      () =>
        Effect.gen(function* run() {
          const { origin, seen } = yield* otherSite;
          const start = Date.now() - 30 * MINUTE;
          for (const [session, snapshots] of [
            [SESSION, recording(start, origin)],
            [MOBILE_SESSION, mobileRecording(start, origin)],
          ] as const) {
            yield* sendSnapshots(
              "recording-referrer-visitor",
              session,
              snapshots,
            );
            yield* poll(api("/session_recordings/"), ({ text: listed }) => {
              expect(listed).toContain(`"${session}"`);
            });
          }
          const project = yield* E2EProject;
          const playwright = yield* Playwright.Playwright;
          const browser = yield* playwright.launchScoped(chromium);
          const opened = yield* newPage.pipe(
            Effect.provideService(Playwright.Browser, browser),
          );
          const open = new Set<Request>();
          yield* opened.use(async (ui) => {
            ui.on("request", (request) => open.add(request));
            ui.on("requestfinished", (request) => open.delete(request));
            ui.on("requestfailed", (request) => open.delete(request));
          });
          yield* opened.goto(
            `${OPENHAWK_URL}/project/${project.id}/recordings/${SESSION}`,
          );
          yield* opened.use(async (ui) => {
            await ui.getByRole("slider", { name: "Seek" }).fill("5000");
          });
          const unnamed = new Set(SENT.map((name) => `${name} none`));
          yield* poll(seen, (all) => {
            expect(all).toEqual(unnamed);
          });
          yield* opened.use(() => expect.poll(() => open.size).toBe(0));
          expect(yield* seen).toEqual(unnamed);
          yield* opened.goto(
            `${OPENHAWK_URL}/project/${project.id}/recordings/${MOBILE_SESSION}`,
          );
          yield* opened.use(async (ui) => {
            await expect(
              ui
                .frameLocator(".replayer-wrapper iframe")
                .locator("[style*='data:image/png,']"),
            ).toBeVisible();
            await expect.poll(() => open.size).toBe(0);
          });
          expect(yield* seen).toEqual(unnamed);
        }),
    );
  });
});
