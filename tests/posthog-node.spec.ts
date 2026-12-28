import { Effect, Schema } from "effect";
import { expect, test } from "effect-playwright/test";
import { SecureRandom } from "effect/crypto";
import { PostHog } from "posthog-node";

import {
  api,
  E2EProject,
  e2eProject,
  OPENHAWK_URL,
  lakeRows,
  parsed,
  literal,
  personOf,
  poll,
} from "./openhawk.ts";

const client = Effect.fn("client")(function* client(
  secretKey?: string,
  forwardedFor?: string,
  historicalMigration?: boolean,
) {
  const project = yield* E2EProject;
  const errors: unknown[] = [];
  const definitions: number[] = [];
  const posthog = new PostHog(project.token, {
    host: OPENHAWK_URL,
    flushAt: 100,
    flushInterval: 0,
    historicalMigration: historicalMigration ?? false,
    ...(secretKey === undefined
      ? {}
      : {
          secretKey,
          fetch: async (url: string, options: RequestInit) => {
            const response = await fetch(url, options);
            if (new URL(url).pathname === "/flags/definitions") {
              definitions.push(response.status);
            }
            return response;
          },
        }),
    ...(forwardedFor === undefined
      ? {}
      : {
          disableGeoip: false,
          fetch: async (url: string, options: RequestInit) =>
            fetch(url, {
              ...options,
              headers: {
                ...Object.fromEntries(new Headers(options.headers)),
                "x-forwarded-for": forwardedFor,
              },
            }),
        }),
  });
  posthog.on("error", (error: unknown) => {
    errors.push(error);
  });
  return { posthog, errors, definitions };
});

const geo = (properties: Record<string, unknown> | undefined) =>
  Object.keys(properties ?? {})
    .filter((key) => key.startsWith("$geoip_"))
    .toSorted();

const StoredEvent = Schema.Struct({
  event: Schema.String,
  properties: Schema.Record(Schema.String, Schema.Unknown),
});

const storedEvents = (distinctId: string) =>
  Effect.flatMap(
    lakeRows(
      `select event, properties from events
        where distinct_id = ${literal(distinctId)} order by timestamp`,
    ),
    (found) =>
      Schema.decodeUnknownEffect(Schema.Array(StoredEvent))(
        found.map((row): unknown => ({
          event: row["event"],
          properties: parsed(String(row["properties"])),
        })),
      ),
  );

const uuid = SecureRandom.SecureRandom.use((random) => random.uuidV4());

// https://github.com/Jobflow-io/effect-playwright/blob/37cd83a9f519e324ed7e76c4978a11303fa1e1f9/src/test.ts#L355-L360
test.describe(() => {
  test.layer(e2eProject("e2e"))((it) => {
    it.describe("posthog-node 6", () => {
      it.effect("delivers a capture over Capture V1", () =>
        Effect.gen(function* run() {
          const distinctId = `node6-${yield* uuid}`;
          const { posthog, errors } = yield* client();
          posthog.capture({
            distinctId,
            event: "node6 signup",
            properties: { plan: "pro" },
          });
          yield* Effect.promise(() => posthog.shutdown());
          expect(errors).toEqual([]);
          yield* poll(storedEvents(distinctId), (stored) => {
            expect(stored.map((row) => row.event)).toEqual(["node6 signup"]);
          });
          const [stored] = yield* storedEvents(distinctId);
          expect(stored?.properties).toMatchObject({
            plan: "pro",
            $lib: "posthog-node",
          });
        }),
      );

      it.effect(
        "stores the visitor's IP from X-Forwarded-For, the leftmost address in its short form, with only Cloudflare's country and continent",
        () =>
          Effect.gen(function* run() {
            const proxied = `node6-proxied-${yield* uuid}`;
            const direct = `node6-direct-${yield* uuid}`;
            const behindProxy = yield* client(
              undefined,
              "unknown, 2A00:1450:4001:80B:0:0:0:200E, 198.51.100.1",
            );
            behindProxy.posthog.capture({
              distinctId: proxied,
              event: "proxied",
            });
            yield* Effect.promise(() => behindProxy.posthog.shutdown());
            const plain = yield* client(undefined, "127.0.0.1");
            plain.posthog.capture({ distinctId: direct, event: "direct" });
            yield* Effect.promise(() => plain.posthog.shutdown());
            expect([...behindProxy.errors, ...plain.errors]).toEqual([]);
            yield* poll(storedEvents(direct), (stored) => {
              expect(stored).toHaveLength(1);
            });
            const [located] = yield* storedEvents(direct);
            expect(located?.properties["$ip"]).toBe("127.0.0.1");
            expect(geo(located?.properties)).toEqual(
              expect.arrayContaining([
                "$geoip_city_name",
                "$geoip_continent_code",
                "$geoip_country_code",
                "$geoip_time_zone",
              ]),
            );
            yield* poll(storedEvents(proxied), (stored) => {
              expect(stored).toHaveLength(1);
            });
            const [visitor] = yield* storedEvents(proxied);
            expect(visitor?.properties).toMatchObject({
              $ip: "2a00:1450:4001:80b::200e",
              $geoip_country_code: located?.properties["$geoip_country_code"],
              $geoip_country_name: located?.properties["$geoip_country_name"],
              $geoip_continent_code:
                located?.properties["$geoip_continent_code"],
            });
            expect(geo(visitor?.properties)).toEqual([
              "$geoip_continent_code",
              "$geoip_continent_name",
              "$geoip_country_code",
              "$geoip_country_name",
            ]);
          }),
      );

      it.effect("alias() joins the alias to the user's person", () =>
        Effect.gen(function* run() {
          const user = `node6-user-${yield* uuid}`;
          const alias = `node6-alias-${yield* uuid}`;
          const { posthog, errors } = yield* client();
          posthog.capture({ distinctId: alias, event: "browsed" });
          posthog.capture({ distinctId: user, event: "signed up" });
          yield* Effect.promise(() => posthog.flush());
          posthog.alias({ distinctId: user, alias });
          yield* Effect.promise(() => posthog.shutdown());
          expect(errors).toEqual([]);
          yield* poll(personOf(alias), (person) => {
            expect(person?.distinct_ids.toSorted()).toEqual([alias, user]);
            expect(person?.is_identified).toBe(true);
          });
        }),
      );

      it.effect(
        "leaves local flags undefined when OpenHawk does not serve flag definitions",
        () =>
          Effect.gen(function* run() {
            const project = yield* E2EProject;
            const { posthog, errors, definitions } = yield* client(
              project.apiKey,
            );
            const flags = yield* Effect.promise(() =>
              posthog.evaluateFlags("user-1", {
                flagKeys: ["beta"],
                onlyEvaluateLocally: true,
              }),
            );
            yield* Effect.promise(() => posthog.shutdown());
            expect(definitions.length).toBeGreaterThan(0);
            expect(new Set(definitions)).toEqual(new Set([404]));
            expect(flags.getFlag("beta")).toBeUndefined();
            expect(errors).toEqual([]);
          }),
      );

      it.effect(
        "identify() sets a person's properties, setPersonProperties() keeps the first $set_once value and unsetPersonProperties() removes one",
        () =>
          Effect.gen(function* run() {
            const user = `node6-properties-${yield* uuid}`;
            const { posthog, errors } = yield* client();
            posthog.identify({
              distinctId: user,
              properties: {
                $set: { plan: "pro", seats: 3 },
                $set_once: { first_plan: "pro" },
              },
            });
            yield* Effect.promise(() => posthog.flush());
            yield* poll(personOf(user), (person) => {
              expect(person?.properties).toMatchObject({
                plan: "pro",
                seats: 3,
                first_plan: "pro",
              });
            });
            posthog.setPersonProperties({
              distinctId: user,
              properties: { plan: "team" },
              propertiesOnce: { first_plan: "team", first_seats: 5 },
            });
            posthog.unsetPersonProperties({
              distinctId: user,
              properties: ["seats"],
            });
            yield* Effect.promise(() => posthog.shutdown());
            expect(errors).toEqual([]);
            yield* poll(personOf(user), (person) => {
              expect(person?.properties).toMatchObject({
                plan: "team",
                first_plan: "pro",
                first_seats: 5,
              });
              expect(person?.properties).not.toHaveProperty("seats");
            });
          }),
      );

      it.effect(
        "a historicalMigration client's event keeps the time it was sent with",
        () =>
          Effect.gen(function* run() {
            const distinctId = `node6-migrated-${yield* uuid}`;
            const { posthog, errors } = yield* client(
              undefined,
              undefined,
              true,
            );
            posthog.capture({
              distinctId,
              event: "imported order",
              timestamp: new Date("2026-03-01T12:00:00Z"),
            });
            yield* Effect.promise(() => posthog.shutdown());
            expect(errors).toEqual([]);
            yield* poll(
              api(
                `/events/?distinct_id=${distinctId}&after=2026-03-01T11:59:00Z&before=2026-03-01T12:01:00Z`,
              ),
              ({ body }) => {
                expect(body).toMatchObject({
                  results: [{ event: "imported order" }],
                });
              },
            );
          }),
      );
    });
  });
});
