import { describe, expect, it } from "@effect/vitest";

import {
  activeMilliseconds,
  consoleLevel,
  hrefFrom,
  isActive,
  isClick,
  isKeypress,
  isMouseActivity,
  summarizeBlock,
} from "./replay-summary.ts";

const incremental = (source: number, extra: Record<string, unknown> = {}) => ({
  type: 3,
  data: { source, ...extra },
});

const consoleEvent = (level: unknown) => ({
  type: 6,
  data: { plugin: "rrweb/console@1", payload: { level, payload: ["x"] } },
});

describe("rrweb event rules", () => {
  it("counts clicks, double clicks, touch ends and right clicks only", () => {
    expect(
      [0, 1, 2, 3, 4, 5, 9].map((type) => isClick(incremental(2, { type }))),
    ).toEqual([false, false, true, true, true, false, true]);
    expect(isClick({ type: 2, data: { source: 2, type: 2 } })).toBe(false);
  });

  it("counts inputs as keypresses and mouse or touch moves as mouse activity", () => {
    expect(isKeypress(incremental(5))).toBe(true);
    expect(isKeypress(incremental(2))).toBe(false);
    expect(
      [1, 2, 3, 6].map((source) => isMouseActivity(incremental(source))),
    ).toEqual([true, true, false, true]);
  });

  it("counts mouse, scroll, resize, input, touch, media and drag sources as activity", () => {
    expect(
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 11, 12].map((source) =>
        isActive(incremental(source)),
      ),
    ).toEqual([
      false,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      false,
      false,
      true,
    ]);
  });

  it("reads a meta href or a custom event's payload href, never JSON-LD", () => {
    expect(hrefFrom({ type: 4, data: { href: " https://a.test/ " } })).toBe(
      "https://a.test/",
    );
    expect(
      hrefFrom({
        type: 5,
        data: { tag: "$pageview", payload: { href: "https://b.test/" } },
      }),
    ).toBe("https://b.test/");
    expect(
      hrefFrom({
        type: 5,
        data: { tag: "$json_ld", payload: { href: "https://c.test/" } },
      }),
    ).toBeUndefined();
    expect(hrefFrom({ type: 4, data: { href: 5 } })).toBeUndefined();
  });

  it("maps console levels to info, warn and error", () => {
    expect(
      [
        "log",
        "info",
        "debug",
        "warn",
        "countReset",
        "error",
        "assert",
        "odd",
        "constructor",
        7,
      ].map((level) => consoleLevel(consoleEvent(level))),
    ).toEqual([
      "info",
      "info",
      "info",
      "warn",
      "warn",
      "error",
      "error",
      "info",
      "info",
      "info",
    ]);
    expect(
      consoleLevel({ type: 6, data: { plugin: "rrweb/network@1" } }),
    ).toBeUndefined();
  });
});

const active = (time: number) => ({ time, active: true });
const idle = (time: number) => ({ time, active: false });

describe("activeMilliseconds", () => {
  it("splits active stretches after 5 s without activity", () => {
    expect(
      activeMilliseconds([active(0), active(1000), active(7000), active(7500)]),
    ).toBe(1500);
  });

  it("counts a lone active event as 1 ms and inactive time as none", () => {
    expect(activeMilliseconds([idle(0), active(100), idle(9000)])).toBe(1);
    expect(activeMilliseconds([idle(0), idle(9000)])).toBe(0);
    expect(activeMilliseconds([])).toBe(0);
  });

  it("sorts by time first", () => {
    expect(activeMilliseconds([active(3000), active(1000)])).toBe(2000);
  });
});

describe("summarizeBlock", () => {
  it("sums one block, skipping events with no usable time", () => {
    expect(
      summarizeBlock([
        { data: { type: 4, data: { href: "https://a.test/1" } }, time: 1000 },
        { data: incremental(1), time: 1100 },
        { data: incremental(2, { type: 2 }), time: 1200 },
        { data: incremental(5), time: 1300 },
        { data: consoleEvent("error"), time: 1400 },
        { data: consoleEvent("warn"), time: 1400 },
        { data: consoleEvent("log"), time: 1400 },
        { data: { type: 4, data: { href: "https://a.test/2" } }, time: 1500 },
        { data: incremental(5), time: undefined },
        { data: incremental(5), time: 0 },
        { data: incremental(5), time: 1e16 },
      ]),
    ).toEqual({
      startMs: 1000,
      endMs: 1500,
      firstUrl: "https://a.test/1",
      clickCount: 1,
      keypressCount: 1,
      mouseActivityCount: 2,
      consoleLogCount: 1,
      consoleWarnCount: 1,
      consoleErrorCount: 1,
      activeMilliseconds: 400,
      eventCount: 8,
    });
  });

  it("cuts a long first URL without splitting a character", () => {
    const href = `https://a.test/${"a".repeat(4096 - 16)}\u{1F600}`;
    const { firstUrl } = summarizeBlock([
      { data: { type: 4, data: { href } }, time: 1000 },
    ]);
    expect(firstUrl?.isWellFormed()).toBe(true);
  });
});
