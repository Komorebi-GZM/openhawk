import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SecureRandom } from "effect/crypto";

import { checkCapture } from "./capture-check.ts";
import { normalize } from "./envelope.ts";
import { normalizeEventProperties } from "./person-properties.ts";

describe("normalizeEventProperties", () => {
  it("lifts browser, page and campaign properties into $set and $set_once", () => {
    expect(
      normalizeEventProperties("$pageview", {
        $browser: "Chrome",
        $current_url: "https://app.test/dash?utm_source=x",
        $screen_width: 1440,
        utm_source: "newsletter",
        $lib: "web",
      }),
    ).toEqual({
      $browser: "Chrome",
      $current_url: "https://app.test/dash?utm_source=x",
      $screen_width: 1440,
      utm_source: "newsletter",
      $lib: "web",
      $set: {
        $browser: "Chrome",
        $current_url: "https://app.test/dash?utm_source=x",
        $screen_width: 1440,
        utm_source: "newsletter",
      },
      $set_once: {
        $initial_browser: "Chrome",
        $initial_current_url: "https://app.test/dash?utm_source=x",
        $initial_screen_width: 1440,
        $initial_utm_source: "newsletter",
      },
    });
  });

  it("leaves an event without such properties as it is", () => {
    const properties = { plan: "pro" };
    expect(normalizeEventProperties("signup", properties)).toBe(properties);
  });

  it("keeps the event's own $set and $set_once values", () => {
    const result = normalizeEventProperties("$pageview", {
      $browser: "Chrome",
      $set: { $browser: "Custom", email: "a@b.c" },
      $set_once: { $initial_browser: "First" },
    });
    expect(result["$set"]).toEqual({ $browser: "Custom", email: "a@b.c" });
    expect(result["$set_once"]).toEqual({ $initial_browser: "First" });
  });

  it("sets a null in $set but never in $set_once", () => {
    const result = normalizeEventProperties("$pageview", { gclid: null });
    expect(result["$set"]).toEqual({ gclid: null });
    expect(result["$set_once"]).toEqual({});
  });

  it("treats a malformed $set as empty", () => {
    const result = normalizeEventProperties("$pageview", {
      $os: "Mac OS X",
      $set: "oops",
    });
    expect(result["$set"]).toEqual({ $os: "Mac OS X" });
  });

  it("reads $os_name as $os, and keeps it off the person", () => {
    expect(
      normalizeEventProperties("$pageview", { $os_name: "iOS" }),
    ).toMatchObject({
      $os: "iOS",
      $os_name: "iOS",
      $set: { $os: "iOS" },
      $set_once: { $initial_os: "iOS" },
    });
    const both = normalizeEventProperties("$pageview", {
      $os: null,
      $os_name: "Android",
    });
    expect(both["$set"]).toEqual({ $os: null });
    expect(both["$set_once"]).toEqual({ $initial_os: "Android" });
  });

  it("doesn't lift a server's host OS", () => {
    const result = normalizeEventProperties("x", {
      $is_server: true,
      $os: "Linux",
      $os_version: "6.1",
      $os_name: "Linux",
      $browser: "none",
    });
    expect(result["$os"]).toBe("Linux");
    expect(result["$set"]).toEqual({ $os_name: "Linux", $browser: "none" });
    expect(result["$set_once"]).toEqual({
      $initial_os_name: "Linux",
      $initial_browser: "none",
    });
  });

  it("drops person ops from personless events and $groupidentify", () => {
    const cases: readonly (readonly [string, Record<string, unknown>])[] = [
      ["$pageview", { $process_person_profile: false }],
      ["$groupidentify", {}],
    ];
    for (const [event, extra] of cases) {
      const result = normalizeEventProperties(event, {
        $current_url: "https://app.test/",
        $set: { plan: "pro" },
        $set_once: { first: 1 },
        $unset: ["old"],
        ...extra,
      });
      expect(result).not.toHaveProperty("$set");
      expect(result).not.toHaveProperty("$set_once");
      expect(result).not.toHaveProperty("$unset");
      expect(result["$current_url"]).toBe("https://app.test/");
    }
  });

  it("skips $snapshot and $performance_event", () => {
    const properties = { $current_url: "https://app.test/" };
    expect(normalizeEventProperties("$snapshot", properties)).toBe(properties);
    expect(normalizeEventProperties("$performance_event", properties)).toBe(
      properties,
    );
  });

  it.effect("runs on captured events, after top-level $set is folded in", () =>
    Effect.gen(function* test() {
      const events = yield* checkCapture({
        event: "$pageview",
        $set: { $pathname: "/mine" },
        properties: {
          token: "phc_a",
          distinct_id: "u",
          $pathname: "/dash",
        },
      }).pipe(
        Effect.flatMap((checked) =>
          normalize(checked, new Date("2026-12-07T12:00:00Z")),
        ),
        Effect.provide(SecureRandom.layerWebCrypto),
      );
      expect(events.at(0)?.properties).toMatchObject({
        $set: { $pathname: "/mine" },
        $set_once: { $initial_pathname: "/dash" },
      });
    }),
  );
});
