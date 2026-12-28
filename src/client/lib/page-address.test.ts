import { describe, expect, it } from "@effect/vitest";

import { shortAddresses } from "./page-address.ts";

const CHECKOUT = "https://shop.example.com/checkout?step=2#pay";

describe("shortAddresses", () => {
  it("leaves out the site when every page is on it", () => {
    const short = shortAddresses([CHECKOUT, null, "https://shop.example.com/"]);
    expect(short(CHECKOUT)).toBe("/checkout");
    expect(short("https://shop.example.com/")).toBe("/");
  });

  it("names the site as soon as there are two", () => {
    const short = shortAddresses([CHECKOUT, "https://docs.example.com/start"]);
    expect(short(CHECKOUT)).toBe("shop.example.com/checkout");
    expect(short("https://docs.example.com/start")).toBe(
      "docs.example.com/start",
    );
  });

  it("tells pages apart that live behind the #", () => {
    const orders = "https://app.example.com/#/orders";
    expect(shortAddresses([orders])(orders)).toBe("#/orders");
  });

  it("names an app's screen that has no path", () => {
    const settings = "myapp://settings";
    expect(shortAddresses([settings])(settings)).toBe("settings");
  });

  it("shows text that isn't an address as it was sent", () => {
    expect(shortAddresses(["screen: Home"])("screen: Home")).toBe(
      "screen: Home",
    );
  });
});
