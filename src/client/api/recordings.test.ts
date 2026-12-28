import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { strFromU8, gzipSync, strToU8 } from "fflate";

import { read } from "./atoms.ts";
import { Budget } from "./recording-gunzip.ts";
import type { RrwebEvent } from "./recordings.ts";
import {
  byWindow,
  navigationsOf,
  pageAt,
  parseBlock,
  snapshotsAtom,
} from "./recordings.ts";
import { failureText, loadFailure } from "./request.ts";
import { ORIGIN, fakeApi } from "./testing/fake-api.ts";

const line = (
  windowId: string,
  type: number,
  timestamp: number,
  data: unknown,
) => JSON.stringify([windowId, { type, timestamp, data }]);

const compressed = (value: unknown): string =>
  strFromU8(gzipSync(strToU8(JSON.stringify(value))), true);

const view = (id: number, childWireframes: readonly unknown[] = []) => ({
  id,
  width: 9,
  height: 9,
  childWireframes,
});

const imageWith = (attributes: object) => ({
  node: { tagName: "img", attributes },
});

describe("recording snapshots", () => {
  it("plays each tab on its own and drops tabs it can't replay", () => {
    const events = parseBlock(
      [
        line("b", 2, 30, { node: {} }),
        line("b", 3, 40, { source: 1 }),
        line("d", 2, 50, { node: {} }),
        line("a", 3, 20, { source: 1 }),
        line("a", 2, 10, { node: {} }),
        line("c", 3, 15, { source: 1 }),
      ].join("\n"),
    );
    expect(
      byWindow(events).map((tab) => ({
        id: tab.id,
        times: tab.events.map((event) => event.timestamp),
      })),
    ).toEqual([
      { id: "a", times: [10, 20] },
      { id: "b", times: [30, 40] },
    ]);
  });

  it("redraws a changed app view once, under the views that cover it", () => {
    const photo = (label: string) =>
      view(20, [{ ...view(21), type: "text", text: label }]);
    const [tab] = byWindow(
      parseBlock(
        [
          line("a", 4, 9, { href: "cart", width: 9, height: 9 }),
          line("a", 2, 10, {
            wireframes: [view(10, [photo("old"), view(30)])],
          }),
          line("a", 3, 20, {
            source: 0,
            updates: [
              {
                parentId: 20,
                wireframe: { ...view(21), type: "text", text: "new" },
              },
              { parentId: 10, wireframe: photo("new") },
            ],
          }),
        ].join("\n"),
      ),
    );
    expect(tab?.events[2]?.data).toMatchObject({
      removes: [{ parentId: 10, id: 20 }],
      adds: [
        { parentId: 10, nextId: 30, node: { id: 20 } },
        { parentId: 20, node: { id: 21 } },
        { parentId: 21, node: { textContent: "new" } },
      ],
    });
  });

  it("plays an app recording that has odd views, page changes and no size", () => {
    const web = {
      source: 0,
      adds: [],
      removes: [],
      texts: [{ id: 8, value: "Paid" }],
      attributes: [],
    };
    const [tab] = byWindow(
      parseBlock(
        [
          line("a", 2, 10, { wireframes: [{ ...view(7), type: "__proto__" }] }),
          line("a", 3, 11, web),
        ].join("\n"),
      ),
    );
    expect(tab?.events.map(({ type }) => type)).toEqual([4, 2, 3]);
    expect(tab?.events[0]?.data).toMatchObject({ width: 9, height: 9 });
    expect(tab?.events[2]?.data).toEqual(web);
  });

  it("swaps an app's screenshot in place until the next page starts", () => {
    const shot = (timestamp: number, base64: string) =>
      line("a", 2, timestamp, {
        wireframes: [
          { id: 20, width: 9, height: 9, type: "screenshot", base64 },
        ],
      });
    const [tab] = byWindow(
      parseBlock(
        [
          line("a", 4, 10, { href: "cart", width: 9, height: 9 }),
          shot(11, "first"),
          shot(12, "second"),
          line("a", 4, 13, { href: "cart", width: 9, height: 9 }),
          line("a", 3, 14, {
            source: 0,
            updates: [
              {
                wireframe: {
                  id: 20,
                  width: 9,
                  height: 9,
                  type: "screenshot",
                  base64: "third",
                },
              },
            ],
          }),
        ].join("\n"),
      ),
    );
    expect(tab?.events.map(({ type }) => type)).toEqual([4, 2, 3, 4, 2]);
    expect(tab?.events[2]?.data).toMatchObject({
      attributes: [
        { id: 20, attributes: { src: "data:image/png;base64,second" } },
      ],
    });
  });

  it.each([0, 10])(
    "plays an app's screenshots sent as changes to view %i",
    (parentId) => {
      const shot = (timestamp: number, base64: string) =>
        line("a", 3, timestamp, {
          source: 0,
          updates: [
            {
              parentId,
              wireframe: {
                id: 20,
                width: 9,
                height: 9,
                type: "screenshot",
                base64,
              },
            },
          ],
        });
      const [tab] = byWindow(
        parseBlock(
          [
            line("a", 4, 10, { href: "cart", width: 9, height: 9 }),
            shot(11, "first"),
            shot(12, "second"),
          ].join("\n"),
        ),
      );
      expect(tab?.events.map(({ type }) => type)).toEqual([4, 2, 3]);
      expect(JSON.stringify(tab?.events[1]?.data)).toContain("first");
      expect(JSON.stringify(tab?.events[2]?.data)).toContain("second");
    },
  );

  it("unpacks a compressed full snapshot", () => {
    const [first] = parseBlock(
      JSON.stringify([
        "a",
        {
          type: 2,
          timestamp: 1,
          cv: "2024-10",
          data: compressed({ node: { id: 1 } }),
        },
      ]),
    );
    expect(first?.event.data).toEqual({ node: { id: 1 } });
  });

  it("takes a page's own referrer settings out, packed or not", () => {
    const image = { src: "https://shop.test/a.png", alt: "Referrer" };
    const css = `background: url("https://shop.test/b.png"`;
    const node = {
      tagName: "head",
      childNodes: [
        {
          tagName: "meta",
          attributes: { name: "referrer", content: "origin" },
        },
        { tagName: "img", attributes: { ...image, referrerPolicy: "origin" } },
        { tagName: "input", attributes: { name: "referrer" } },
        {
          tagName: "p",
          attributes: { style: `${css} referrer-policy(origin))` },
        },
      ],
    };
    const packed = {
      source: 0,
      adds: compressed([{ parentId: 1, node }]),
      attributes: compressed([
        { id: 1, attributes: { ...image, referrerpolicy: "origin" } },
      ]),
    };
    const cleaned = {
      tagName: "head",
      childNodes: [
        { tagName: "meta", attributes: { content: "origin" } },
        { tagName: "img", attributes: image },
        { tagName: "input", attributes: { name: "referrer" } },
        { tagName: "p", attributes: { style: `${css} /**/)` } },
      ],
    };
    const events = parseBlock(
      [
        line("a", 2, 1, { node }),
        JSON.stringify([
          "a",
          { type: 3, timestamp: 2, cv: "2024-10", data: packed },
        ]),
      ].join("\n"),
    );
    expect(events.map(({ event }) => event.data)).toEqual([
      { node: cleaned },
      {
        source: 0,
        adds: [{ parentId: 1, node: cleaned }],
        attributes: [{ id: 1, attributes: image }],
      },
    ]);
  });

  it.each([
    ["a list", { referrerPolicy: ["origin"] }, {}],
    [
      "CSS escapes",
      { style: String.raw`url("a" \r\65 ferrer-pol\000069 cy(origin))` },
      { style: `url("a" /**/)` },
    ],
    [
      "one setting around another",
      { style: `url("a" referrer-referrer-policy()policy(origin))` },
      { style: `url("a" referrer-/**/policy(origin))` },
    ],
    [
      "an unfinished setting",
      { style: `url("a" referrer-policy(origin` },
      { style: `url("a" /**/` },
    ],
  ])("takes out a referrer setting written as %s", (_name, sent, left) => {
    const [first] = parseBlock(line("a", 2, 1, imageWith(sent)));
    expect(first?.event.data).toEqual(imageWith(left));
  });

  it.each([
    { name: { toString: "example" } },
    { name: [{ toString: "example" }] },
  ])("plays a custom event whose fields can't be read as text", (payload) => {
    const [first] = parseBlock(line("a", 5, 1, { tag: "cart", payload }));
    expect(first?.event.data).toMatchObject({
      tag: "cart",
      payload: { name: payload.name },
    });
  });

  it.each([
    ["large", 40 * 1024 * 1024],
    ["small", 10 * 1024],
  ])("refuses a %s field that states too small a size", (_name, spaces) => {
    const bomb = gzipSync(strToU8(`{}${" ".repeat(spaces)}`));
    bomb.set([2, 0, 0, 0], bomb.length - 4);
    expect(() =>
      parseBlock(
        JSON.stringify([
          "a",
          { type: 2, timestamp: 1, cv: "2024-10", data: strFromU8(bomb, true) },
        ]),
      ),
    ).toThrow("too large");
  });

  it("refuses a recording once its total passes the budget", () => {
    const field = compressed({ node: "x".repeat(1000) });
    const text = JSON.stringify([
      "a",
      { type: 2, timestamp: 1, cv: "2024-10", data: field },
    ]);
    const budget = new Budget(1500);
    parseBlock(text, budget);
    expect(() => parseBlock(text, budget)).toThrow("too large");
  });
});

const serving = (block: string) =>
  fakeApi(ORIGIN, async (request) =>
    new URL(request.url).searchParams.has("start_blob_key")
      ? new Response(block, {
          headers: { "content-type": "application/jsonl" },
        })
      : Response.json({
          sources: [
            {
              source: "blob_v2",
              start_timestamp: "2026-12-07T12:00:00.000Z",
              end_timestamp: "2026-12-07T12:00:01.000Z",
              blob_key: "0",
            },
          ],
          sources_version: "1",
          replay_proxy_token: null,
          block_token: null,
          block_token_expires_at: null,
        }),
  );

const DAMAGED = /^This recording is damaged and can't be played\.$/u;

describe("a recording that can't be read", () => {
  it.effect.each([
    [
      "too large",
      JSON.stringify([
        "a",
        {
          type: 2,
          timestamp: 1,
          cv: "2024-10",
          data: strFromU8(gzipSync(new Uint8Array(40 * 1024 * 1024)), true),
        },
      ]),
      /too large/u,
    ],
    ["not JSON", "[broken", DAMAGED],
    [
      "badly compressed",
      JSON.stringify([
        "a",
        {
          type: 2,
          timestamp: 1,
          cv: "2024-10",
          data: `broken${compressed({ node: { id: 1 } }).slice(6)}`,
        },
      ]),
      DAMAGED,
    ],
  ] as const)("fails when a block is %s", ([name, block, message]) =>
    Effect.gen(function* test() {
      const failure = yield* Effect.flip(
        read(snapshotsAtom({ projectId: 1, sessionId: name })),
      );
      expect(failureText(loadFailure(failure))).toMatch(message);
    }).pipe(Effect.provide(serving(block))),
  );
});

describe("the page a recording shows", () => {
  const navigations = navigationsOf(
    parseBlock(
      [
        line("a", 4, 1000, { href: "https://shop.test/", width: 1, height: 1 }),
        line("a", 2, 1001, { node: {} }),
        line("a", 3, 4000, { source: 1 }),
        line("a", 5, 4500, {
          tag: "$pageview",
          payload: { href: "https://shop.test/products" },
        }),
        line("a", 5, 4600, { tag: "$identify", payload: { href: "x" } }),
        line("a", 4, 5000, {
          href: "https://shop.test/cart",
          width: 1,
          height: 1,
        }),
        line("a", 2, 5001, { node: {} }),
        line("a", 4, 9000, { width: 1, height: 1 }),
        line("a", 4, 9500, { href: "", width: 1, height: 1 }),
      ].join("\n"),
    ).map(({ event }): RrwebEvent => event),
  );

  it("is the page of the last navigation at or before the time", () => {
    expect(pageAt(navigations, 1000)).toBe("https://shop.test/");
    expect(pageAt(navigations, 4499)).toBe("https://shop.test/");
    expect(pageAt(navigations, 4500)).toBe("https://shop.test/products");
    expect(pageAt(navigations, 4999)).toBe("https://shop.test/products");
    expect(pageAt(navigations, 5000)).toBe("https://shop.test/cart");
    expect(pageAt(navigations, 9999)).toBe("https://shop.test/cart");
  });

  it("goes back to the earlier page when the time moves back", () => {
    expect(pageAt(navigations, 9999)).toBe("https://shop.test/cart");
    expect(pageAt(navigations, 4700)).toBe("https://shop.test/products");
  });

  it("is unknown before the first navigation", () => {
    expect(pageAt(navigations, 999)).toBeNull();
  });
});
