import { describe, expect, test } from "vitest";

import { newPagesOf, titleOf } from "./describe-event.ts";

const click = (element: string, text: string | null = null) =>
  titleOf({ event: "$autocapture", action: "click", text, element });

const on = (event: string, url: string | null) => ({
  uuid: event,
  event,
  distinct_id: "visitor",
  timestamp: "2026-12-22T12:00:00.000Z",
  window_id: "",
  device_time: null,
  url,
  action: null,
  text: null,
  element: "",
  error_types: null,
  error_values: null,
});

describe("titleOf", () => {
  test("keeps a name people chose exactly as they sent it", () => {
    const named = { action: null, text: null, element: "" };
    expect(titleOf({ event: "item saved", ...named })).toBe("item saved");
    expect(titleOf({ event: "$pageview", ...named })).toBe("Pageview");
  });

  test("names the button around a clicked icon, by its label", () => {
    const icon = 'svg.icon:nth-child="1"nth-of-type="1"';
    const button = String.raw`button.save:attr__aria-label="Save \"draft\""nth-child="2"nth-of-type="1"`;
    expect(click(`${icon};${button};div:nth-child="1"nth-of-type="1"`)).toBe(
      'Clicked button with aria label "Save "draft""',
    );
  });

  test("doesn't take a label from an element around the clicked one", () => {
    expect(
      click('a:nth-child="1"nth-of-type="1";nav:attr__aria-label="Main"'),
    ).toBe("Clicked link");
  });
});

describe("newPagesOf", () => {
  test("names a page only when it changes", () => {
    expect(
      newPagesOf([
        on("$pageview", "https://shop.test/cart"),
        on("$autocapture", "https://shop.test/cart?step=2"),
        on("sent by the server", null),
        on("item saved", "https://shop.test/cart"),
        on("$exception", "https://shop.test/checkout"),
        on("$pageview", "https://shop.test/checkout"),
        on("$pageview", "https://shop.test/cart"),
      ]),
    ).toEqual(["/cart", "", "", "", "", "/checkout", "/cart"]);
  });
});
