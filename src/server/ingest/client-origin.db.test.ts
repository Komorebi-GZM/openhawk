import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { serve, testApp } from "../testing/app.ts";
import {
  resetSentRows,
  sentRows,
  sentProperties,
} from "../testing/projected-stream.ts";

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const LONDON_CF = {
  country: "GB",
  city: "London",
  continent: "EU",
  timezone: "Europe/London",
};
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
const COUNTRY_KEYS = [
  "$geoip_country_code",
  "$geoip_country_name",
  "$geoip_continent_code",
  "$geoip_continent_name",
];
const PROXY_IP = "2a06:98c0:3600::103";

const capture = (
  distinctId: string,
  headers: Record<string, string>,
  cf: Record<string, string>,
  properties: Record<string, unknown> = {},
) =>
  serve(
    Object.assign(
      new Request("https://openhawk.test/e/", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({
          event: "signed_up",
          properties: {
            token: "phc_test",
            distinct_id: distinctId,
            ...properties,
          },
        }),
      }),
      { cf },
    ),
    { database: adminLayer },
  ).pipe(Effect.map((response) => response.status));

const stored = (distinctId: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient;
    const sent = sentRows.filter(
      (row) =>
        row.kind === "event" &&
        row.project_id === 1 &&
        row.distinct_id === distinctId,
    );
    expect(sent).toHaveLength(1);
    const [row] = sent;
    if (!row) {
      return yield* Effect.die(new Error("Missing event"));
    }
    const [receipt] = yield* sql<{
      readonly person: Record<string, unknown> | null;
    }>`
      select p.properties as person
      from basin_receipts r
      left join person_distinct_ids d
        on d.project_id = r.project_id and d.distinct_id = ${row.distinct_id}
      left join persons p on p.id = d.person_id and p.project_id = d.project_id
      where r.project_id = ${row.project_id} and r.uuid = ${row.uuid}::uuid and r.event = ${row.event}
    `;
    expect(receipt).toBeDefined();
    return {
      event: sentProperties(row.properties),
      person: receipt?.person ?? undefined,
    };
  });

const geoKeys = (properties: Record<string, unknown> | undefined) =>
  Object.keys(properties ?? {}).filter((key) => key.includes("geoip"));

beforeEach(() =>
  Effect.gen(function* reset() {
    resetSentRows();
    yield* query(
      "truncate basin_receipts, basin_retention, person_distinct_ids, persons, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name) values ('phc_test', 'test')",
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "the client's address",
  (it) => {
    it.effect(
      "stores the visitor's IP from X-Forwarded-For, not the proxy's address",
      () =>
        Effect.gen(function* test() {
          expect(
            yield* capture(
              "proxied",
              {
                "cf-connecting-ip": PROXY_IP,
                "x-forwarded-for": `2001:DB8:0:0:0:0:0:7, ${PROXY_IP}`,
              },
              PROXY_CF,
            ),
          ).toBe(200);
          const row = yield* stored("proxied");
          expect(row.event["$ip"]).toBe("2001:db8::7");
          expect(geoKeys(row.event).toSorted()).toEqual(
            COUNTRY_KEYS.toSorted(),
          );
        }),
    );

    it.effect(
      "stores only Cloudflare's country and continent for a proxied visitor, on the event and the person",
      () =>
        Effect.gen(function* test() {
          expect(
            yield* capture(
              "located",
              {
                "cf-connecting-ip": PROXY_IP,
                "x-forwarded-for": `81.2.69.142, ${PROXY_IP}`,
              },
              PROXY_CF,
            ),
          ).toBe(200);
          const row = yield* stored("located");
          expect(row.event).toMatchObject({
            $ip: "81.2.69.142",
            $geoip_country_code: "US",
            $geoip_country_name: "United States",
            $geoip_continent_code: "NA",
            $geoip_continent_name: "North America",
          });
          expect(geoKeys(row.event).toSorted()).toEqual(
            COUNTRY_KEYS.toSorted(),
          );
          expect(row.person).toMatchObject({
            $geoip_country_code: "US",
            $geoip_continent_code: "NA",
            $geoip_city_name: null,
            $geoip_subdivision_1_code: null,
            $geoip_postal_code: null,
            $geoip_latitude: null,
            $geoip_longitude: null,
            $geoip_time_zone: null,
            $initial_geoip_country_code: "US",
            $initial_geoip_city_name: null,
          });
        }),
    );

    it.effect(
      "stores no location for an event whose $ip isn't the visitor's",
      () =>
        Effect.gen(function* test() {
          expect(
            yield* capture(
              "other-ip",
              {
                "cf-connecting-ip": PROXY_IP,
                "x-forwarded-for": `81.2.69.142, ${PROXY_IP}`,
              },
              PROXY_CF,
              { $ip: "198.51.100.9" },
            ),
          ).toBe(200);
          const row = yield* stored("other-ip");
          expect(row.event["$ip"]).toBe("198.51.100.9");
          expect(geoKeys(row.event)).toEqual([]);
          expect(geoKeys(row.person)).toEqual([]);
        }),
    );

    it.effect(
      "stores the leftmost X-Forwarded-For entry, as PostHog does, and Cloudflare's address and location without one",
      () =>
        Effect.gen(function* test() {
          expect(
            yield* capture(
              "spoofed",
              {
                "cf-connecting-ip": "203.0.113.7",
                "x-forwarded-for": "198.51.100.1, 203.0.113.7",
              },
              LONDON_CF,
            ),
          ).toBe(200);
          const spoofed = yield* stored("spoofed");
          expect(spoofed.event["$ip"]).toBe("198.51.100.1");
          expect(geoKeys(spoofed.event).toSorted()).toEqual(
            COUNTRY_KEYS.toSorted(),
          );
          expect(
            yield* capture(
              "direct",
              { "cf-connecting-ip": "203.0.113.7" },
              LONDON_CF,
            ),
          ).toBe(200);
          const row = yield* stored("direct");
          expect(row.event).toMatchObject({
            $ip: "203.0.113.7",
            $geoip_city_name: "London",
            $geoip_country_code: "GB",
            $geoip_time_zone: "Europe/London",
            $geoip_continent_code: "EU",
          });
          expect(row.person).toMatchObject({
            $geoip_city_name: "London",
            $initial_geoip_country_code: "GB",
          });
        }),
    );
  },
);
