import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Schema } from "effect";

import {
  captured,
  event,
  personOf,
  propertiesOf,
  query,
  services,
  write,
  resetPeople,
} from "../testing/person-writes-fixture.ts";
import { sentRows } from "../testing/projected-stream.ts";

beforeEach(resetPeople);

const liftPageview = (properties: Record<string, unknown>) =>
  captured({
    event: "$pageview",
    properties: {
      token: "phc_test",
      distinct_id: "lift",
      $process_person_profile: true,
      $geoip_disable: true,
      ...properties,
    },
  });
const ridePageview = (
  properties: Record<string, unknown>,
  name = "$pageview",
) =>
  captured({
    event: name,
    properties: { token: "phc_test", distinct_id: "ride", ...properties },
  });

const pageview = (page: string, extra: Record<string, unknown> = {}) =>
  captured({
    event: "$pageview",
    properties: {
      token: "phc_test",
      distinct_id: "u1",
      $current_url: page,
      $pathname: new URL(page).pathname,
      $browser: "Chrome",
      $os: "Mac OS X",
      $device_type: "Desktop",
      $referrer: "$direct",
      $viewport_width: 1280,
      utm_source: null,
      ...extra,
    },
  });

layer(services, { excludeTestServices: true })("person properties", (it) => {
  it.effect("creates a person from its first event, $set over $set_once", () =>
    Effect.gen(function* test() {
      const first = event(
        "signup",
        "u1",
        { $set: { plan: "pro" }, $set_once: { plan: "free", source: "ads" } },
        "2026-12-07T09:30:00.000Z",
      );
      yield* write([first]);
      expect(yield* personOf("u1")).toEqual({
        properties: {
          plan: "pro",
          source: "ads",
          $creator_event_uuid: first.uuid,
        },
        is_identified: false,
        created_at: "2026-12-07T09:30:00.000Z",
        last_seen_at: "2026-12-07T09:00:00.000Z",
      });
    }),
  );

  it.effect("applies $set, $set_once and $unset across batches", () =>
    Effect.gen(function* test() {
      yield* write([event("a", "u1", { $set: { plan: "free", old: 1 } })]);
      yield* write([
        event("b", "u1", {
          $set: { plan: "pro" },
          $set_once: { plan: "trial", source: "ads" },
        }),
      ]);
      yield* write([
        event("c", "u1", { $set_once: { source: "seo" }, $unset: ["old"] }),
      ]);
      yield* write([event("d", "u1", { $unset: { plan: true } })]);
      expect(yield* propertiesOf("u1")).toEqual({ source: "ads" });
    }),
  );

  it.effect("folds one batch's events in order", () =>
    Effect.gen(function* test() {
      yield* write([event("a", "u1", { $set: { kept: 1 } })]);
      yield* write([
        event("b", "u1", { $set_once: { first: "b" }, $set: { plan: "free" } }),
        event("c", "u1", { $set_once: { first: "c" }, $unset: ["plan"] }),
        event("d", "u1", { $set_once: { plan: "trial" } }),
        event("e", "u1", { $set: { last: "e" }, $unset: ["kept"] }),
        event("f", "u1", { $set: { last: "f" } }),
      ]);
      expect(yield* propertiesOf("u1")).toEqual({
        first: "b",
        plan: "trial",
        last: "f",
      });
    }),
  );

  it.effect(
    "keeps initial and latest event properties on the person, as PostHog does",
    () =>
      Effect.gen(function* test() {
        yield* write(
          yield* liftPageview({
            $current_url: "https://x.test/a",
            $browser: "Firefox",
            utm_source: "news",
          }),
        );
        yield* write(
          yield* liftPageview({
            $current_url: "https://x.test/b",
            $browser: "Chrome",
          }),
        );
        expect(yield* propertiesOf("lift")).toEqual({
          $browser: "Firefox",
          utm_source: "news",
          $current_url: "https://x.test/a",
          $initial_browser: "Firefox",
          $initial_utm_source: "news",
          $initial_current_url: "https://x.test/a",
        });
      }),
  );

  // posthog-foss e7c70865 rust/personhog-leader/src/person_update.rs:11-47, service.rs:1369-1377
  it.effect(
    "writes a browser or page change only with another change or a person event",
    () =>
      Effect.gen(function* test() {
        yield* write([
          ...(yield* ridePageview({
            $current_url: "https://x.test/a",
            $browser: "Firefox",
          })),
          ...(yield* ridePageview({
            $current_url: "https://x.test/b",
            $browser: "Chrome",
          })),
        ]);
        expect(yield* propertiesOf("ride")).toMatchObject({
          $browser: "Firefox",
          $current_url: "https://x.test/a",
        });
        yield* write(
          yield* ridePageview({
            $browser: "Chrome",
            $set: { plan: "pro", $geoip_time_zone: "UTC" },
          }),
        );
        expect(yield* propertiesOf("ride")).toMatchObject({
          $browser: "Chrome",
          plan: "pro",
        });
        yield* write(
          yield* ridePageview({
            $browser: "Safari",
            $set: { $geoip_time_zone: "CET" },
          }),
        );
        expect(yield* propertiesOf("ride")).toMatchObject({
          $browser: "Chrome",
          $geoip_time_zone: "UTC",
        });
        yield* write(yield* ridePageview({ $browser: "Safari" }, "$set"));
        expect(yield* propertiesOf("ride")).toMatchObject({
          $browser: "Safari",
        });
      }),
  );

  // posthog-foss e7c70865 rust/personhog-leader/src/service.rs:1369-1370, process-persons-step.ts:51
  it.effect(
    "does not write a browser change because the last-seen hour advanced",
    () =>
      Effect.gen(function* test() {
        yield* write([
          event("$pageview", "hour", { $set: { $browser: "Firefox" } }),
        ]);
        yield* write([
          event(
            "$pageview",
            "hour",
            { $set: { $browser: "Chrome" } },
            "2026-12-07T13:10:00.000Z",
          ),
        ]);
        const person = yield* personOf("hour");
        expect(person?.last_seen_at).toBe("2026-12-07T13:00:00.000Z");
        expect(person?.properties).toMatchObject({ $browser: "Firefox" });
      }),
  );

  it.effect(
    "derives the person's browser, page and $initial_ properties from captured pageviews",
    () =>
      Effect.gen(function* test() {
        yield* write(
          yield* pageview("https://app.test/signup", { utm_source: "ads" }),
        );
        yield* write(yield* pageview("https://app.test/dashboard"));
        yield* write(
          yield* pageview("https://app.test/x", {
            $process_person_profile: false,
          }),
        );
        yield* write(
          yield* captured({
            event: "$exception",
            properties: {
              token: "phc_test",
              distinct_id: "u1",
              $current_url: "https://app.test/crash",
            },
          }),
        );
        // posthog-foss e7c70865 rust/personhog-leader/src/person_update.rs:105-126
        expect(yield* propertiesOf("u1")).toEqual({
          $current_url: "https://app.test/dashboard",
          $pathname: "/dashboard",
          $browser: "Chrome",
          $os: "Mac OS X",
          $device_type: "Desktop",
          $referrer: "$direct",
          $viewport_width: 1280,
          utm_source: null,
          $initial_current_url: "https://app.test/signup",
          $initial_pathname: "/signup",
          $initial_browser: "Chrome",
          $initial_os: "Mac OS X",
          $initial_device_type: "Desktop",
          $initial_referrer: "$direct",
          $initial_viewport_width: 1280,
          $initial_utm_source: "ads",
        });
        const payloads = sentRows.map((row) =>
          Schema.decodeUnknownSync(
            Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
          )(row.properties),
        );
        expect(
          payloads.find((row) => row["$pathname"] === "/dashboard")?.[
            "$set_once"
          ],
        ).toMatchObject({ $initial_current_url: "https://app.test/dashboard" });
        expect(
          payloads.find((row) => row["$pathname"] === "/x"),
        ).not.toHaveProperty("$set");
      }),
  );

  it.effect("leaves people and groups alone on an error, as PostHog does", () =>
    Effect.gen(function* test() {
      yield* write([event("a", "u1", { $set: { plan: "free" } })]);
      const before = yield* personOf("u1");
      const error = {
        $process_person_profile: true,
        $set: { plan: "pro" },
        $groups: { company: "acme" },
      };
      yield* write([
        event("$exception", "u1", error, "2026-12-07T15:10:00.000Z"),
        event("$exception", "error-only", error, "2026-12-07T15:10:00.000Z"),
      ]);
      expect(yield* personOf("u1")).toEqual(before);
      expect(yield* personOf("error-only")).toBeUndefined();
      expect(yield* query("select 1 from group_type_mappings")).toEqual([]);
      yield* write([event("a", "error-only")]);
      expect(yield* personOf("error-only")).toBeDefined();
      expect(yield* propertiesOf("error-only")).toEqual({});
    }),
  );

  it.effect("keeps properties unchanged on a heatmap", () =>
    Effect.gen(function* test() {
      yield* write([event("a", "u1", { $set: { plan: "free" } })]);
      yield* write([event("$$heatmap", "u1", { $set: { plan: "pro" } })]);
      expect(yield* propertiesOf("u1")).toEqual({ plan: "free" });
    }),
  );

  it.effect("moves last_seen_at to the latest hour, never back", () =>
    Effect.gen(function* test() {
      yield* write([event("a", "u1", {}, "2026-12-07T14:59:59.999Z")]);
      expect((yield* personOf("u1"))?.last_seen_at).toBe(
        "2026-12-07T14:00:00.000Z",
      );
      yield* write([
        event("b", "u1", {}, "2026-12-07T16:20:00.000Z"),
        event("c", "u1", {}, "2026-12-07T15:00:00.000Z"),
      ]);
      yield* write([event("d", "u1", {}, "2026-12-07T10:00:00.000Z")]);
      expect((yield* personOf("u1"))?.last_seen_at).toBe(
        "2026-12-07T16:00:00.000Z",
      );
    }),
  );
});
