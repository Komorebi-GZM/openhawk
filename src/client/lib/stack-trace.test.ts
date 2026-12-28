import { describe, expect, it } from "@effect/vitest";

import { exceptionsOf, stackText } from "./stack-trace.ts";

const thrown = (frames: readonly Record<string, unknown>[]) =>
  exceptionsOf({
    $exception_list: [
      { type: "TypeError", value: "boom", stacktrace: { frames } },
    ],
  })[0]?.frames;

describe("stack trace frames", () => {
  it("names a frame without a function <anonymous>", () => {
    expect(
      thrown([
        { function: "?", filename: "app.js", lineno: 1, colno: 2 },
        { filename: "app.js", lineno: 3, colno: 4 },
        { function: "", filename: "app.js", lineno: 5, colno: 6 },
        { function: null, filename: "app.js", lineno: null, colno: null },
      ])?.map((frame) => frame.name),
    ).toEqual(["<anonymous>", "<anonymous>", "<anonymous>", "<anonymous>"]);
  });

  it("shows the path of a URL without its query or hash, and keeps the whole URL as the source", () => {
    const [frame] =
      thrown([
        {
          function: "renderCartLine",
          filename:
            "https://shop.example.com/assets/cart.js?v=3&token=phc_secret#top",
          lineno: 95,
          colno: 62,
        },
      ]) ?? [];
    expect(frame).toMatchObject({
      name: "renderCartLine",
      location: "/assets/cart.js:95:62",
      source:
        "https://shop.example.com/assets/cart.js?v=3&token=phc_secret#top:95:62",
    });
  });

  it("keeps the host when the script is the page itself", () => {
    const [frame] =
      thrown([
        {
          function: "onClick",
          filename: "http://shop.localhost:4173/?token=phc_secret&fail=1",
          lineno: 95,
          colno: 62,
        },
      ]) ?? [];
    expect(frame?.location).toBe("shop.localhost:4173/:95:62");
  });

  it("strips the query from a relative file name", () => {
    const [frame] =
      thrown([
        { function: "f", filename: "app.js?v=2#x", lineno: 1, colno: 2 },
      ]) ?? [];
    expect(frame?.location).toBe("app.js:1:2");
  });

  it("strips only the query from file paths that are not network URLs", () => {
    expect(
      thrown([
        {
          function: "a",
          filename: String.raw`C:\app\main.js`,
          lineno: 1,
          colno: 2,
        },
        {
          function: "b",
          filename: "//cdn.example.com/app.js?v=3",
          lineno: 3,
          colno: 4,
        },
      ])?.map((frame) => frame.location),
    ).toEqual(["//cdn.example.com/app.js:3:4", String.raw`C:\app\main.js:1:2`]);
  });

  it("uses the resolved source position of a symbolicated frame", () => {
    const [frame] =
      thrown([
        {
          function: "a",
          resolved_name: "addToCart",
          filename: "https://shop.example.com/app.min.js?v=9",
          lineno: 1,
          colno: 5000,
          resolved: true,
          source: "src/cart.ts",
          line: 42,
          column: 7,
        },
      ]) ?? [];
    expect(frame).toMatchObject({
      name: "addToCart",
      location: "src/cart.ts:42:7",
      source: "src/cart.ts:42:7",
      resolved: true,
    });
  });

  it("shows a frame that PostHog processed without a source map", () => {
    const [exception] = exceptionsOf({
      $exception_list: [
        {
          type: "ReferenceError",
          stacktrace: {
            type: "resolved",
            frames: [
              {
                mangled_name: "Object.dispatch",
                source: "/static/chunk.js",
                line: 26,
                column: 23,
                resolved: false,
              },
            ],
          },
        },
      ],
    });
    expect(exception?.frames).toMatchObject([
      { name: "Object.dispatch", location: "/static/chunk.js:26:23" },
    ]);
  });

  it("shows the full path of a Dart frame", () => {
    const path = "package:sample/main.dart";
    const sent = { platform: "dart", abs_path: path, lineno: 7 };
    expect(
      thrown([sent, { ...sent, filename: "main.dart" }])?.map(
        (frame) => frame.location,
      ),
    ).toEqual([`${path}:7`, `${path}:7`]);
  });

  it("shows where a custom frame is, also when it was sent as resolved", () => {
    const sent = { platform: "custom", filename: "cart.ex", lineno: 90 };
    expect(
      thrown([sent, { ...sent, resolved: true }])?.map(
        (frame) => frame.location,
      ),
    ).toEqual(["cart.ex:90", "cart.ex:90"]);
  });

  it("lists the innermost frame first", () => {
    expect(
      thrown([
        { function: "outer", filename: "a.js" },
        { function: "inner", filename: "a.js" },
      ])?.map((frame) => frame.name),
    ).toEqual(["inner", "outer"]);
  });
});

describe("stackText", () => {
  it("writes each exception with its newest call first and full locations", () => {
    const frames = [
      {
        function: "main",
        filename: "https://a.test/main.js",
        lineno: 1,
        colno: 2,
      },
      {
        function: "pay",
        filename: "https://a.test/pay.js",
        lineno: 3,
        colno: 4,
      },
    ];
    expect(
      stackText(
        exceptionsOf({
          $exception_list: [
            { type: "TypeError", value: "boom", stacktrace: { frames } },
            { type: "Cause", value: "" },
          ],
        }),
      ),
    ).toBe(
      `TypeError: boom
    at pay (https://a.test/pay.js:3:4)
    at main (https://a.test/main.js:1:2)

Cause`,
    );
  });
});
