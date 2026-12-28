import { describe, expect, it } from "@effect/vitest";

import type { IngestEvent } from "../ingest/envelope.ts";
import { withClientIp } from "./client-ip.ts";

const LONDON = {
  ip: "203.0.113.7",
  geo: {
    city_name: "London",
    country_code: "GB",
    country_name: "United Kingdom",
    continent_code: "EU",
    continent_name: "Europe",
    latitude: 51.5,
    longitude: -0.12,
    time_zone: "Europe/London",
  },
};

const event = (
  properties: Record<string, unknown> = {},
  overrides: Partial<IngestEvent> = {},
): IngestEvent => ({
  token: "phc_a",
  uuid: "0193f6d2-7c1e-7000-8000-000000000001",
  event: "signed_up",
  distinctId: "user-1",
  properties: { $set: {}, $set_once: {}, ...properties },
  timestamp: "2026-12-07T12:00:00.000Z",
  receivedAt: "2026-12-07T12:00:01.000Z",
  origin: LONDON,
  ...overrides,
});

const nulls = (prefix: string) =>
  Object.fromEntries(
    [
      "city_name",
      "city_confidence",
      "subdivision_2_name",
      "subdivision_2_code",
      "subdivision_1_name",
      "subdivision_1_code",
      "country_name",
      "country_code",
      "continent_name",
      "continent_code",
      "postal_code",
      "latitude",
      "longitude",
      "accuracy_radius",
      "time_zone",
    ].map((key) => [`${prefix}${key}`, null]),
  );

const prefixed = (prefix: string) =>
  Object.fromEntries(
    Object.entries(LONDON.geo).map(([key, value]) => [
      `${prefix}${key}`,
      value,
    ]),
  );

describe("withClientIp", () => {
  it("sets $ip to the connecting address and geolocates it, as PostHog's GeoIP does", () => {
    const [stored] = withClientIp([event({ plan: "pro" })], new Set());
    expect(stored?.properties).toEqual({
      plan: "pro",
      $ip: "203.0.113.7",
      ...prefixed("$geoip_"),
      $set: { ...nulls("$geoip_"), ...prefixed("$geoip_") },
      $set_once: {
        ...nulls("$initial_geoip_"),
        ...prefixed("$initial_geoip_"),
      },
    });
  });

  it("keeps a $ip the client sent, and doesn't geolocate it", () => {
    const [stored] = withClientIp([event({ $ip: "198.51.100.1" })], new Set());
    expect(stored?.properties).toEqual({
      $ip: "198.51.100.1",
      $set: {},
      $set_once: {},
    });
  });

  it("geolocates a $ip the client sent when it is the visitor's address written another way, as PostHog looks up the event's $ip", () => {
    const visitor = { ip: "2001:db8::7", geo: LONDON.geo };
    const stored = withClientIp(
      [
        event({ $ip: "2001:DB8:0:0:0:0:0:7" }, { origin: visitor }),
        event({ $ip: "::ffff:cb00:7107" }, { origin: LONDON }),
      ],
      new Set(),
    );
    expect(
      stored.map((row) => [
        row.properties["$ip"],
        row.properties["$geoip_country_code"],
      ]),
    ).toEqual([
      ["2001:DB8:0:0:0:0:0:7", "GB"],
      ["::ffff:cb00:7107", "GB"],
    ]);
  });

  it("drops $ip, the client's included, for a project that anonymizes IPs, and keeps the location, as PostHog does", () => {
    const stored = withClientIp(
      [
        event(),
        event({ $ip: "198.51.100.1" }, { token: "phc_b" }),
        event({ $geoip_disable: true }),
      ],
      new Set(["phc_a", "phc_b"]),
    );
    expect(stored.map((each) => each.properties)).toEqual([
      {
        ...prefixed("$geoip_"),
        $set: { ...nulls("$geoip_"), ...prefixed("$geoip_") },
        $set_once: {
          ...nulls("$initial_geoip_"),
          ...prefixed("$initial_geoip_"),
        },
      },
      { $set: {}, $set_once: {} },
      { $geoip_disable: true, $set: {}, $set_once: {} },
    ]);
  });

  it("leaves geolocation out under $geoip_disable, or with no location", () => {
    const stored = withClientIp(
      [
        event({ $geoip_disable: true }),
        event({}, { origin: { ip: "203.0.113.7" } }),
      ],
      new Set(),
    );
    expect(stored.map((each) => each.properties)).toEqual([
      { $geoip_disable: true, $ip: "203.0.113.7", $set: {}, $set_once: {} },
      { $ip: "203.0.113.7", $set: {}, $set_once: {} },
    ]);
  });

  it("geolocates a personless event without giving it person updates", () => {
    const [stored] = withClientIp(
      [event({}, { properties: { $process_person_profile: false } })],
      new Set(),
    );
    expect(stored?.properties).toEqual({
      $process_person_profile: false,
      $ip: "203.0.113.7",
      ...prefixed("$geoip_"),
    });
  });

  it("leaves an event with no connecting address as it was", () => {
    const { origin: _origin, ...sent } = event({ plan: "pro" });
    expect(withClientIp([sent], new Set())).toEqual([sent]);
  });
});
