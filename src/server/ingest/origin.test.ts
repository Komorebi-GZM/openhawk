import { expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import { serve, testApp } from "../testing/app.ts";
import type { IngestEvent } from "./envelope.ts";
import { EventSink } from "./event-sink.ts";

const capturing = () => {
  const written: IngestEvent[] = [];
  const sink = EventSink.of({
    write: (events) =>
      Effect.sync(() => {
        written.push(...events);
      }),
  });
  return { written, sink };
};

const CF = {
  country: "GB",
  city: "London",
  continent: "EU",
  latitude: "51.5",
  longitude: "-0.125",
  timezone: "Europe/London",
  region: "England",
  regionCode: "ENG",
  postalCode: "EC1A",
  asn: 13_335,
};

const LONDON = {
  city_name: "London",
  country_code: "GB",
  country_name: "United Kingdom",
  continent_code: "EU",
  continent_name: "Europe",
  latitude: 51.5,
  longitude: -0.125,
  time_zone: "Europe/London",
  subdivision_1_name: "England",
  subdivision_1_code: "ENG",
  postal_code: "EC1A",
};

const send = (
  path: string,
  init: { readonly body: string; readonly headers: Record<string, string> },
  cf: unknown,
  env: Readonly<Record<string, string>> = {},
) => {
  const { written, sink } = capturing();
  const request = new Request(`https://openhawk.test${path}`, {
    method: "POST",
    body: init.body,
    headers: init.headers,
  });
  return Effect.map(
    serve(cf === undefined ? request : Object.assign(request, { cf }), {
      sink,
      env,
    }),
    (response) => ({ status: response.status, written }),
  );
};

const v0 = (
  headers: Record<string, string>,
  cf: unknown,
  env?: Readonly<Record<string, string>>,
) =>
  send(
    "/e/",
    {
      body: JSON.stringify({
        event: "signed_up",
        properties: { token: "phc_a", distinct_id: "user-1" },
      }),
      headers: { "content-type": "application/json", ...headers },
    },
    cf,
    env,
  );

layer(testApp)("the connecting client", (it) => {
  it.effect("reaches the sink from Cloudflare's address and location", () =>
    Effect.gen(function* test() {
      const { written } = yield* v0({ "cf-connecting-ip": "203.0.113.7" }, CF);
      expect(written.map((event) => event.origin)).toEqual([
        { ip: "203.0.113.7", geo: LONDON },
      ]);
    }),
  );

  it.effect("reaches the sink over Capture V1 too", () =>
    Effect.gen(function* test() {
      const { status, written } = yield* send(
        "/i/v1/analytics/events",
        {
          body: JSON.stringify({
            created_at: "2026-12-08T12:00:00.000Z",
            batch: [
              {
                event: "signed_up",
                uuid: "0193f6d2-7c1e-7000-8000-00000000000a",
                distinct_id: "user-1",
                timestamp: "2026-12-08T12:00:00.000Z",
                options: {},
                properties: {},
              },
            ],
          }),
          headers: {
            authorization: "Bearer phc_v1",
            "content-type": "application/json",
            "user-agent": "posthog-node/6.8.3",
            "posthog-sdk-info": "posthog-node/6.8.3",
            "posthog-attempt": "1",
            "posthog-request-id": "0193f6d2-7c1e-7000-8000-0000000000ff",
            "posthog-request-timestamp": "2026-12-08T12:00:00.000Z",
            "cf-connecting-ip": "2001:db8::1",
          },
        },
        { country: "T1", continent: "XX", latitude: "nope" },
      );
      expect(status).toBe(200);
      expect(written.map((event) => event.origin)).toEqual([
        { ip: "2001:db8::1" },
      ]);
    }),
  );

  it.effect("is left out without an address", () =>
    Effect.gen(function* test() {
      const { written } = yield* v0({ "x-forwarded-for": "unknown" }, CF);
      expect(written.map((event) => event.origin)).toEqual([undefined]);
      expect(written[0]).not.toHaveProperty("origin");
    }),
  );
});

const PROXY_IP = "2a06:98c0:3600::103";
const PROXY_CF = {
  country: "US",
  city: "Ashburn",
  continent: "NA",
  latitude: "39.0",
  longitude: "-77.5",
  timezone: "America/New_York",
  region: "Virginia",
  regionCode: "VA",
  postalCode: "20147",
};

const US = {
  country_code: "US",
  country_name: "United States",
  continent_code: "NA",
  continent_name: "North America",
};

layer(testApp)("a client behind a proxy", (it) => {
  it.effect(
    "reaches the sink from X-Forwarded-For, with Cloudflare's full location only when that names the connecting client",
    () =>
      Effect.gen(function* test() {
        const origins = yield* Effect.forEach(
          [
            { ip: PROXY_IP, forwarded: "203.0.113.7", cf: PROXY_CF },
            { ip: "203.0.113.7", forwarded: "203.0.113.7", cf: CF },
            { ip: "2001:db8::7", forwarded: "2001:DB8:0:0:0:0:0:7", cf: CF },
          ],
          ({ ip, forwarded, cf }) =>
            Effect.map(
              v0({ "cf-connecting-ip": ip, "x-forwarded-for": forwarded }, cf),
              ({ written }) => written.map((event) => event.origin),
            ),
          { concurrency: "unbounded" },
        );
        expect(origins).toEqual([
          [{ ip: "203.0.113.7", geo: US }],
          [{ ip: "203.0.113.7", geo: LONDON }],
          [{ ip: "2001:db8::7", geo: LONDON }],
        ]);
      }),
  );

  it.effect(
    "gives a proxied visitor only Cloudflare's country and continent, none for a private address, and keeps a direct visitor's full location",
    () =>
      Effect.gen(function* test() {
        const cases = [
          [PROXY_IP, "81.2.69.142", PROXY_CF, { ip: "81.2.69.142", geo: US }],
          [
            PROXY_IP,
            "2A00:1450:4001:80B:0:0:0:200E",
            { ...PROXY_CF, country: "HK", continent: "AS" },
            {
              ip: "2a00:1450:4001:80b::200e",
              geo: {
                country_code: "HK",
                country_name: "Hong Kong",
                continent_code: "AS",
                continent_name: "Asia",
              },
            },
          ],
          [
            PROXY_IP,
            "::ffff:81.2.69.142",
            PROXY_CF,
            { ip: "::ffff:81.2.69.142", geo: US },
          ],
          [PROXY_IP, "81.2.69.142", undefined, { ip: "81.2.69.142" }],
          [
            PROXY_IP,
            "81.2.69.142",
            { ...PROXY_CF, city: null, postalCode: null },
            { ip: "81.2.69.142", geo: US },
          ],
          [
            PROXY_IP,
            "81.2.69.142",
            { country: "XX", city: "Ashburn", timezone: "America/New_York" },
            { ip: "81.2.69.142" },
          ],
          [PROXY_IP, "10.0.0.1", PROXY_CF, { ip: "10.0.0.1" }],
          [PROXY_IP, "172.31.0.1", PROXY_CF, { ip: "172.31.0.1" }],
          [PROXY_IP, "192.168.1.1", PROXY_CF, { ip: "192.168.1.1" }],
          [PROXY_IP, "100.64.0.1", PROXY_CF, { ip: "100.64.0.1" }],
          [PROXY_IP, "169.254.1.1", PROXY_CF, { ip: "169.254.1.1" }],
          [PROXY_IP, "127.0.0.1", PROXY_CF, { ip: "127.0.0.1" }],
          [PROXY_IP, "::ffff:10.0.0.1", PROXY_CF, { ip: "::ffff:10.0.0.1" }],
          [PROXY_IP, "fc00::1", PROXY_CF, { ip: "fc00::1" }],
          [PROXY_IP, "fe80::1", PROXY_CF, { ip: "fe80::1" }],
          [PROXY_IP, "::1", PROXY_CF, { ip: "::1" }],
          [PROXY_IP, "172.32.0.1", PROXY_CF, { ip: "172.32.0.1", geo: US }],
          [PROXY_IP, "fc::1", PROXY_CF, { ip: "fc::1", geo: US }],
          [
            "81.2.69.142",
            "81.2.69.142",
            { ...CF, city: null, postalCode: null },
            {
              ip: "81.2.69.142",
              geo: Object.fromEntries(
                Object.entries(LONDON).filter(
                  ([key]) => key !== "city_name" && key !== "postal_code",
                ),
              ),
            },
          ],
          [
            "81.2.69.142",
            "81.2.69.142",
            { ...CF, country: "FR" },
            {
              ip: "81.2.69.142",
              geo: {
                ...LONDON,
                country_code: "FR",
                country_name: "France",
              },
            },
          ],
        ] as const;
        const origins = yield* Effect.forEach(
          cases,
          ([connecting, forwarded, cf]) =>
            Effect.map(
              v0(
                {
                  "cf-connecting-ip": connecting,
                  "x-forwarded-for": forwarded,
                },
                cf,
              ),
              ({ written }) => written.map((event) => event.origin),
            ),
          { concurrency: "unbounded" },
        );
        expect(origins).toEqual(cases.map(([, , , origin]) => [origin]));
      }),
  );

  it.effect(
    "takes the leftmost entry, as PostHog does, even one the client wrote",
    () =>
      Effect.gen(function* test() {
        const { written } = yield* v0(
          {
            "cf-connecting-ip": "203.0.113.7",
            "x-forwarded-for": "198.51.100.1, 203.0.113.7",
          },
          CF,
        );
        expect(written.map((event) => event.origin)).toEqual([
          {
            ip: "198.51.100.1",
            geo: {
              country_code: "GB",
              country_name: "United Kingdom",
              continent_code: "EU",
              continent_name: "Europe",
            },
          },
        ]);
      }),
  );

  it.effect(
    "skips entries that aren't IP addresses, and falls back to Cloudflare's when none is",
    () =>
      Effect.gen(function* test() {
        const skipped = yield* v0(
          {
            "cf-connecting-ip": PROXY_IP,
            "x-forwarded-for":
              "unknown, 203.0.113.7:443, [2001:db8::1], 203.0.113.07, 2001:db8::1%eth0, , 198.51.100.1",
          },
          PROXY_CF,
        );
        const none = yield* v0(
          { "cf-connecting-ip": "203.0.113.7", "x-forwarded-for": "unknown, " },
          CF,
        );
        expect(
          [skipped, none].map(({ written }) =>
            written.map((event) => event.origin),
          ),
        ).toEqual([
          [{ ip: "198.51.100.1", geo: US }],
          [{ ip: "203.0.113.7", geo: LONDON }],
        ]);
      }),
  );

  it.effect(
    "ignores an X-Forwarded-For that isn't all visible ASCII, as PostHog does",
    () =>
      Effect.gen(function* test() {
        const { written } = yield* v0(
          {
            "cf-connecting-ip": "203.0.113.7",
            "x-forwarded-for": "198.51.100.7, nod\u00E9",
          },
          CF,
        );
        expect(written.map((event) => event.origin)).toEqual([
          { ip: "203.0.113.7", geo: LONDON },
        ]);
      }),
  );

  it.effect("writes IPv6 addresses in their short form, as PostHog does", () =>
    Effect.gen(function* test() {
      const cases = [
        ["2001:DB8:0:0:0:0:0:1", "2001:db8::1"],
        ["2001:db8:0:0:1:0:0:1", "2001:db8::1:0:0:1"],
        ["::FFFF:203.0.113.7", "::ffff:203.0.113.7"],
        ["::ffff:cb00:7107", "::ffff:203.0.113.7"],
        [" 2001:db8::1 ", "2001:db8::1"],
      ];
      const origins = yield* Effect.forEach(
        cases,
        ([sent]) =>
          Effect.map(
            v0(
              {
                "cf-connecting-ip": PROXY_IP,
                "x-forwarded-for": `${sent}, ${PROXY_IP}`,
              },
              PROXY_CF,
            ),
            ({ written }) => written.map((event) => event.origin),
          ),
        { concurrency: "unbounded" },
      );
      expect(origins).toEqual(
        cases.map(([, stored]) => [{ ip: stored, geo: US }]),
      );
    }),
  );
});
