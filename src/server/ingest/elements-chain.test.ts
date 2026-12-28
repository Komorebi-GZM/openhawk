import { effect, expect, it, layer } from "@effect/vitest";
import { Effect, Result } from "effect";

import {
  decodeStreamRecord,
  MAX_STREAM_ROW_BYTES,
  streamRowBytes,
} from "../storage/stream-record.ts";
import * as app from "../testing/app.ts";
import { body, capturing, event, post } from "./capture-v1.test-support.ts";
import { normalizeEventProperties } from "./person-properties.ts";

const tapped = ($elements: unknown, rest: Record<string, unknown> = {}) =>
  normalizeEventProperties("$autocapture", { $elements, ...rest });

const chainOf = ($elements: unknown) => tapped($elements)["$elements_chain"];

const NO_POSITION = 'nth-child="0"nth-of-type="0"';

const TAP = [
  { tag_name: "BuyButton", $el_text: "Buy" },
  {
    tag_name: "Row",
    attr__testID: "buy",
    attr__accessibilityLabel: "Buy now",
    attr__style: "color:red",
  },
  { tag_name: "App" },
];
const TAP_CHAIN = [
  `BuyButton:${NO_POSITION}text="Buy"`,
  `Row:attr__accessibilityLabel="Buy now"attr__style="color:red"attr__testID="buy"${NO_POSITION}`,
  `App:${NO_POSITION}`,
].join(";");

// https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/nodejs/src/common/utils/elements-chain.test.ts
it.each([
  [
    "links, classes, ids and quotes",
    [
      {
        tag_name: "a",
        attr__href: "/a-url",
        attr__class: "small",
        $el_text: "bla bla",
        attr__number: 33,
        "attr__data-attr": 'something " that; could mess up',
        nth_child: 1,
        nth_of_type: 0,
      },
      { tag_name: "button", attr__class: "btn btn-primary" },
      { tag_name: "div" },
      { tag_name: "div", attr__id: "nested" },
    ],
    [
      String.raw`a.small:attr__class="small"attr__data-attr="something \" that; could mess up"attr__href="/a-url"attr__number="33"href="/a-url"nth-child="1"nth-of-type="0"text="bla bla"`,
      `button.btn.btn-primary:attr__class="btn btn-primary"${NO_POSITION}`,
      `div:${NO_POSITION}`,
      `div:attr__id="nested"attr_id="nested"${NO_POSITION}`,
    ].join(";"),
  ],
  [
    "classes with quotes and colons",
    [{ tag_name: "a", attr__class: 'xy:z small"' }],
    String.raw`a.small.xy:z:attr__class="xy:z small\""${NO_POSITION}`,
  ],
  [
    "classes without a tag, sorted",
    [{ attr__class: "something another" }],
    `.another.something:attr__class="something another"${NO_POSITION}`,
  ],
  [
    "a list of classes",
    [{ attr__class: ["btn-sm", "btn"] }],
    `.btn.btn-sm:attr__class="btn,btn-sm"${NO_POSITION}`,
  ],
  [
    "double spaces between classes",
    [{ attr__class: "b  a" }],
    `..a.b:attr__class="b  a"${NO_POSITION}`,
  ],
  [
    "an empty attribute",
    [{ tag_name: "div", attr__empty: "" }],
    `div:attr__empty=""${NO_POSITION}`,
  ],
  [
    "positions and an emoji",
    [{ tag_name: "div", nth_child: 1, nth_of_type: 2, $el_text: "💻" }],
    'div:nth-child="1"nth-of-type="2"text="💻"',
  ],
  [
    "long texts and links",
    [
      {
        tag_name: "a",
        $el_text: "a".repeat(2050),
        attr__href: "a".repeat(2050),
      },
    ],
    `a:attr__href="${"a".repeat(2050)}"href="${"a".repeat(2048)}"${NO_POSITION}text="${"a".repeat(400)}"`,
  ],
  [
    "backslashes and line breaks",
    [{ tag_name: "p", $el_text: 'a\\b\n"c\\"' }],
    `p:${NO_POSITION}text="a\\b\n\\"c\\\\""`,
  ],
  [
    "quotes in names, capitals and digits",
    [{ attr__b: 1, attr__B: 2, attr__a10: 3, attr__a9: 4, 'attr__"': 5 }],
    String.raw`:attr__\"="5"attr__a10="3"attr__a9="4"attr__b="1"attr__B="2"${NO_POSITION}`,
  ],
  [
    "odd values",
    [
      {
        tag_name: 5,
        $el_text: ["x", "y"],
        attr__id: 0,
        attr__list: [1, [2, null]],
        attr__object: { deep: { er: 1 } },
        attr__yes: true,
        nth_child: null,
        nth_of_type: "3",
        other: "left out",
      },
    ],
    '5:attr__id="0"attr__list="1,2,"attr__object="[object Object]"attr__yes="true"nth-child="0"nth-of-type="3"text="x,y"',
  ],
] as const)("builds the chain PostHog builds: %s", (_name, elements, chain) => {
  expect(chainOf(elements)).toBe(chain);
});

// https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/nodejs/src/ingestion/common/steps/event-processing/create-event.test.ts#L90-L144
it("stores the chain in place of the list", () => {
  expect(tapped(TAP, { other: "value" })).toEqual({
    $elements_chain: TAP_CHAIN,
    other: "value",
  });
  expect(tapped(TAP, { $elements_chain: "" })).toEqual({
    $elements_chain: TAP_CHAIN,
  });
});

it("leaves an event with a chain as it is", () => {
  const properties = { $elements: TAP, $elements_chain: "span:" };
  expect(normalizeEventProperties("$autocapture", properties)).toBe(properties);
});

it.each([
  ["an empty list", []],
  ["text", "abc"],
  ["an object", { length: 1 }],
  ["a number", 5],
  ["null", null],
  ["an element that is null", [{ tag_name: "a" }, null]],
  ["an attribute that is null", [{ tag_name: "a", attr__x: null }]],
  ["text that is a number", [{ tag_name: "a", $el_text: 5 }]],
  ["a class that is a number", [{ tag_name: "a", attr__class: 5 }]],
  ["a list with a class that is null", [{ attr__class: ["a", null] }]],
  ["a value without text", [{ attr__x: { toString: 1 } }]],
  ["an element that is text", [{ tag_name: "a" }, "b"]],
  ["an element that is a list", [{ tag_name: "a" }, []]],
])("leaves a list it can't read as it is: %s", (_name, $elements) => {
  const properties = { $elements };
  expect(normalizeEventProperties("$autocapture", properties)).toBe(properties);
});

it("keeps text that is cut inside an emoji storable", () => {
  expect(chainOf([{ $el_text: `${"a".repeat(399)}💻` }])).toBe(
    `:${NO_POSITION}text="${"a".repeat(399)}\uFFFD"`,
  );
});

const rowBytes = (properties: Readonly<Record<string, unknown>>) => {
  const row = decodeStreamRecord({
    kind: "event",
    request_index: 0,
    project_id: 1,
    uuid: "0193f6d2-7c1e-7000-8000-00000000000a",
    event: "$autocapture",
    distinct_id: "u".repeat(200),
    timestamp: "2026-12-08T12:00:00.000Z",
    received_at: "2026-12-08T12:00:00.000Z",
    properties: JSON.stringify(properties),
  });
  return streamRowBytes(Result.getOrThrow(row));
};

it.each([
  ["many elements", Array.from({ length: 100_000 }, () => ({}))],
  [
    "many quotes",
    Array.from({ length: 300 }, () => ({ attr__a: '"'.repeat(600) })),
  ],
])("never makes an event too large to store: %s", (_name, $elements) => {
  const properties = { $elements };
  expect(rowBytes(properties)).toBeLessThan(MAX_STREAM_ROW_BYTES);
  expect(rowBytes(tapped($elements))).toBeLessThan(MAX_STREAM_ROW_BYTES);
});

it.each([
  ["quotes in an ID", [{ attr__id: '"'.repeat(59_000) }]],
  ["quotes in a link", [{ attr__href: '"'.repeat(2000) }]],
  ["empty elements", Array.from({ length: 1000 }, () => ({}))],
])("builds no chain several times larger than the list: %s", (_name, list) => {
  const properties = { $elements: list };
  expect(normalizeEventProperties("$autocapture", properties)).toBe(properties);
});

it.each([
  ["1,000 elements with only a name", { tag_name: "V" }, 1000],
  ["20 long texts", { tag_name: "Text", $el_text: "é".repeat(1024) }, 20],
  ["20 long links", { tag_name: "a", attr__href: "h".repeat(2048) }, 20],
  ["20 IDs with quotes", { tag_name: "V", attr__id: '"buy" "now"' }, 20],
])("builds the chain of an ordinary tap: %s", (_name, element, length) => {
  expect(chainOf(Array.from({ length }, () => element))).toBeTypeOf("string");
});

layer(app.testApp)("every way in", (test) => {
  const properties = { token: "phc_a", distinct_id: "u", $elements: TAP };

  test.effect.each([
    "/e/",
    "/i/v0/e/",
    "/batch/",
    "/capture/",
    "/track/",
  ] as const)("builds the chain on %s", (path) =>
    Effect.gen(function* () {
      const { written, sink } = capturing();
      const sent = { event: "$autocapture", properties };
      const answer = yield* app.call(
        path,
        {
          method: "POST",
          body: JSON.stringify(
            path === "/batch/" ? { api_key: "phc_a", batch: [sent] } : sent,
          ),
        },
        { sink },
      );
      expect(answer.status).toBe(200);
      expect(written[0]?.properties["$elements_chain"]).toBe(TAP_CHAIN);
      expect(written[0]?.properties).not.toHaveProperty("$elements");
    }),
  );
});

effect("builds the chain on /i/v1/analytics/events", () =>
  Effect.gen(function* () {
    const { written, sink } = capturing();
    const answer = yield* post(
      {
        body: body([
          event({ event: "$autocapture", properties: { $elements: TAP } }),
        ]),
      },
      { sink },
    );
    expect(answer.status).toBe(200);
    expect(written[0]?.properties["$elements_chain"]).toBe(TAP_CHAIN);
    expect(written[0]?.properties).not.toHaveProperty("$elements");
  }).pipe(Effect.provide(app.testApp)),
);
