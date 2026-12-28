import { expect, it } from "@effect/vitest";

import { elementsOf } from "./event-elements.ts";

const EMPTY = {
  event: null,
  text: null,
  tag_name: null,
  attr_class: null,
  href: null,
  attr_id: null,
  nth_child: null,
  nth_of_type: null,
  attributes: {},
};

// https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/posthog/test/test_element_model.py
it.each([
  ["", []],
  [
    "button.primary;div",
    [
      { ...EMPTY, tag_name: "button", attr_class: ["primary"], order: 0 },
      { ...EMPTY, tag_name: "div", order: 1 },
    ],
  ],
  [
    String.raw`a.md:flex.small:attr__href="/a;b"attr_id="buy"href="/a;b"nth-child="2"nth-of-type="x"text="Say \"hi\" now";:nth-child="0"`,
    [
      {
        event: null,
        text: String.raw`Say \"hi\" now`,
        tag_name: "a",
        attr_class: ["md:flex", "small"],
        href: "/a;b",
        attr_id: "buy",
        nth_child: 2,
        nth_of_type: null,
        attributes: { attr__href: "/a;b" },
        order: 0,
      },
      { ...EMPTY, nth_child: 0, order: 1 },
    ],
  ],
  [
    'a"b;c',
    [
      { ...EMPTY, tag_name: "a", order: 0 },
      { ...EMPTY, tag_name: "b", order: 1 },
      { ...EMPTY, tag_name: "c", order: 2 },
    ],
  ],
])("reads the elements chain %j as PostHog does", (chain, elements) => {
  expect(elementsOf(chain)).toEqual(elements);
});

it("reads at most the 1,000 elements nearest the click", () => {
  expect(elementsOf("a;".repeat(500_000))).toHaveLength(1000);
});
