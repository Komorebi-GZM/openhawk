import { Context, Effect, Layer, Option, Schema } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";
import legacy from "posthog-js-1.395.0/package.json" with { type: "json" };

import { cronOf } from "../src/stacks/cloudflare/jobs.ts";
import { portableSql } from "./database.ts";
import {
  api,
  apiJson,
  E2EProject,
  e2eProject,
  lakeRows,
  literal,
  rawRows,
  parsed,
  newPage,
  parseJson,
  personOf,
  poll,
  rows,
  runCron,
} from "./openhawk.ts";
import { agedPastRetention, offsetsFromCreated } from "./recording-times.ts";
import {
  eventCount,
  inPage,
  openShop,
  recorderStarted,
  recordingStatus,
  SHOP,
} from "./shop.ts";

const CUSTOMER = "e2e-customer";

const SEVEN_HOURS_MS = 7 * 60 * 60 * 1000;

const newShopPage = Effect.gen(function* newShopPage() {
  const page = yield* newPage;
  yield* openShop(page, "/", "array.full.js");
  return page;
});

class ShopVisit extends Context.Service<
  ShopVisit,
  {
    readonly page: Playwright.Page;
    readonly anonymousId: string;
    readonly sessionId: string;
  }
>()("openhawk/tests/ShopVisit") {}

const shopVisit = Layer.effect(
  ShopVisit,
  Effect.gen(function* visitShop() {
    const playwright = yield* Playwright.Playwright;
    const browser = yield* playwright.launchScoped(chromium);
    return yield* newShopPage.pipe(
      Effect.flatMap((page) =>
        Effect.all({
          page: Effect.succeed(page),
          anonymousId: inPage(page, "posthog.get_distinct_id()"),
          sessionId: inPage(page, "posthog.get_session_id()"),
        }),
      ),
      Effect.provideService(Playwright.Browser, browser),
    );
  }),
).pipe(Layer.provide(Playwright.layer));

const Sources = Schema.Struct({ sources: Schema.Array(Schema.Unknown) });

const RrwebLine = Schema.Tuple([
  Schema.Unknown,
  Schema.Struct({ type: Schema.Unknown }),
]);

const hasBlobSource = {
  sources: expect.arrayContaining([
    expect.objectContaining({ source: "blob_v2", blob_key: "0" }),
  ]),
};

// https://github.com/Jobflow-io/effect-playwright/blob/37cd83a9f519e324ed7e76c4978a11303fa1e1f9/src/test.ts#L355-L360
test.describe(() => {
  test.layer(e2eProject("e2e", { recording: true }))((it) => {
    it.describe.configure({ mode: "serial" });

    it.layer(shopVisit)("OpenHawk with the posthog-js SDK", (sdk) => {
      sdk.effect("captures a pageview and makes a person from it", () =>
        Effect.gen(function* run() {
          const { anonymousId } = yield* ShopVisit;
          yield* poll(eventCount("event = '$pageview'"), (count) => {
            expect(count).toBe(1);
          });
          yield* poll(personOf(anonymousId), (person) => {
            expect(person?.properties).toMatchObject({
              $initial_pathname: "/",
              $initial_current_url: expect.stringContaining(`${SHOP}/`),
            });
          });
        }),
      );

      sdk.effect(
        "identifies the person and keeps their browser and first page",
        () =>
          Effect.gen(function* run() {
            const { page, anonymousId } = yield* ShopVisit;
            yield* page.locator("#sign-in").click();
            yield* poll(personOf(CUSTOMER), (person) => {
              expect(person?.distinct_ids).toEqual([CUSTOMER, anonymousId]);
            });
            expect((yield* personOf(CUSTOMER))?.properties).toMatchObject({
              email: "customer@e2e.test",
              $browser: "Chrome",
              $initial_browser: "Chrome",
              $initial_pathname: "/",
              $initial_current_url: expect.stringContaining(`${SHOP}/`),
            });
          }),
      );

      sdk.effect("stores a group the person joins", () =>
        Effect.gen(function* run() {
          const { page } = yield* ShopVisit;
          yield* page.locator("#join-acme").click();
          yield* poll(api("/groups_types/"), ({ body }) => {
            expect(body).toEqual([
              expect.objectContaining({ group_type: "company" }),
            ]);
          });
          yield* poll(
            api("/groups/find/?group_type_index=0&group_key=acme"),
            ({ body }) => {
              expect(body).toMatchObject({
                group_type_index: 0,
                group_key: "acme",
                group_properties: { name: "Acme" },
              });
            },
          );
        }),
      );

      sdk.effect("groups a thrown error into an issue", () =>
        Effect.gen(function* run() {
          const { page } = yield* ShopVisit;
          yield* page.locator("#check-out").click();
          yield* poll(api("/error_tracking/issues/"), ({ body }) => {
            expect(body).toMatchObject({
              results: [
                {
                  name: "TypeError",
                  description: "Checkout total is undefined",
                  status: "active",
                },
              ],
            });
          });
          const [exception] = yield* lakeRows(
            "select properties from events where event = '$exception'",
          );
          expect(
            parsed(
              typeof exception?.["properties"] === "string"
                ? exception["properties"]
                : "{}",
            ),
          ).toMatchObject({
            $exception_types: ["TypeError"],
            $exception_values: ["Checkout total is undefined"],
          });
          const listed = yield* api("/events/?event=%24exception");
          expect(listed.status).toBe(200);
          expect(listed.body).toMatchObject({
            results: [
              {
                properties: {
                  $exception_types: ["TypeError"],
                  $exception_values: ["Checkout total is undefined"],
                  $exception_fingerprint: expect.any(String),
                  $exception_issue_id: expect.any(String),
                },
              },
            ],
          });
        }),
      );

      sdk.effect(
        "records the session, readable as snapshots with its metadata",
        () =>
          Effect.gen(function* run() {
            const { page, sessionId } = yield* ShopVisit;
            yield* recorderStarted(page);
            yield* page.locator("input[name=search]").fill("socks");
            yield* poll(recordingStatus(sessionId), (status) => {
              expect(status).toBe(200);
            });
            expect(
              (yield* api(`/session_recordings/${sessionId}`)).body,
            ).toMatchObject({
              id: sessionId,
              distinct_id: expect.any(String),
              start_url: expect.stringContaining(`${SHOP}/`),
              snapshot_source: "web",
              person: { distinct_ids: expect.arrayContaining([CUSTOMER]) },
            });
            const { sources } = yield* apiJson(
              `/session_recordings/${sessionId}/snapshots`,
              Sources,
            );
            expect({ sources }).toMatchObject(hasBlobSource);
            const blocks = yield* api(
              `/session_recordings/${sessionId}/snapshots?source=blob_v2&start_blob_key=0&end_blob_key=${sources.length - 1}`,
            );
            expect(blocks.status).toBe(200);
            const lines = yield* Effect.forEach(
              blocks.text.split("\n").filter((line) => line !== ""),
              (line) => parseJson(line),
            );
            const rrwebTypes = lines.map((line) =>
              Option.getOrUndefined(
                Option.map(
                  Schema.decodeUnknownOption(RrwebLine)(line),
                  ([, event]) => event.type,
                ),
              ),
            );
            expect(rrwebTypes).toContain(2);
          }),
      );

      sdk.effect("deletes the person with their events and recordings", () =>
        Effect.gen(function* run() {
          const { page, anonymousId, sessionId } = yield* ShopVisit;
          yield* page.evaluate("posthog.opt_out_capturing()");
          yield* page.close;
          const person = yield* personOf(CUSTOMER);
          expect(person).toBeDefined();
          const deleted = yield* api(
            `/persons/${person?.id ?? ""}/?delete_events=true&delete_recordings=true`,
            "DELETE",
          );
          expect(deleted.status).toBe(202);
          expect((yield* api(`/persons/${person?.id ?? ""}/`)).status).toBe(
            404,
          );
          expect(yield* personOf(CUSTOMER)).toBeUndefined();
          expect(yield* recordingStatus(sessionId)).toBe(404);
          const project = yield* E2EProject;
          const erasures = yield* rows(
            Schema.Struct({ distinctId: Schema.String }),
            portableSql(`
            select distinct_id as "distinctId" from basin_erasure
            where project_id = ${project.id} and cutoff_received_at is not null order by distinct_id
          `),
          );
          expect(erasures.map((row) => row.distinctId)).toEqual(
            [CUSTOMER, anonymousId].toSorted(),
          );
          expect(
            yield* lakeRows(
              `select uuid from events where distinct_id in (${literal(CUSTOMER)}, ${literal(anonymousId)})`,
            ),
          ).toEqual([]);
        }),
      );
    });

    it.describe("replay retention", () => {
      it.effect(
        "the scheduled job deletes a recording past the project's replay retention",
        () =>
          Effect.gen(function* run() {
            const page = yield* newShopPage;
            yield* recorderStarted(page);
            const kept = yield* inPage(page, "posthog.get_session_id()");
            yield* page.locator("input[name=search]").fill("boots");
            yield* poll(recordingStatus(kept), (status) => {
              expect(status).toBe(200);
            });
            yield* page.evaluate("posthog.reset()");
            const expired = yield* inPage(page, "posthog.get_session_id()");
            yield* page.locator("input[name=search]").fill("hats");
            yield* poll(recordingStatus(expired), (status) => {
              expect(status).toBe(200);
            });
            yield* page.close;
            const aged = yield* agedPastRetention(expired);
            expect(aged).toEqual([{ session: expired }]);
            expect(
              yield* parseJson(yield* runCron(cronOf("housekeeping"))),
            ).toMatchObject({ success: true, result: { outcome: "ok" } });
            expect(yield* recordingStatus(expired)).toBe(404);
            expect(yield* recordingStatus(kept)).toBe(200);
            expect(
              (yield* api(`/session_recordings/${kept}/snapshots`)).body,
            ).toMatchObject(hasBlobSource);
          }),
      );
    });

    it.effect(
      `stamps events and the recording from posthog-js ${legacy.version} in a browser seven hours fast at server time`,
      () =>
        Effect.gen(function* run() {
          const page = yield* newPage;
          yield* page.use((native) =>
            native.clock.install({ time: Date.now() + SEVEN_HOURS_MS }),
          );
          yield* openShop(page, "/", "array.full.js", {}, "posthog-js-1.395.0");
          const sessionId = yield* inPage(page, "posthog.get_session_id()");
          yield* recorderStarted(page);
          yield* page.locator("input[name=search]").fill("scarves");
          const project = yield* E2EProject;
          const aheadOf = rawRows(project.id).pipe(
            Effect.map((records) =>
              records
                .filter(
                  (row) =>
                    row.event === "$pageview" && row.session_id === sessionId,
                )
                .map((row) => ({
                  ahead:
                    (Date.parse(row.timestamp) - Date.parse(row.received_at)) /
                    1000,
                })),
            ),
          );
          yield* poll(aheadOf, (pageviews) => {
            expect(pageviews).toHaveLength(1);
            expect(Math.abs(pageviews[0]?.ahead ?? Infinity)).toBeLessThan(60);
          });
          yield* poll(recordingStatus(sessionId), (status) => {
            expect(status).toBe(200);
          });
          const { recordings, blocks } = yield* offsetsFromCreated(sessionId);
          expect(recordings).toHaveLength(1);
          expect(blocks.length).toBeGreaterThan(0);
          for (const seconds of [...recordings, ...blocks].flat()) {
            expect(Math.abs(seconds)).toBeLessThan(180);
          }
          yield* page.close;
        }),
    );

    it.effect("posthog-js loads OpenHawk's empty flags without an error", () =>
      Effect.gen(function* run() {
        const page = yield* newShopPage;
        expect(
          yield* page.evaluate(
            "posthog.featureFlags.reloadFeatureFlagsAsync()",
          ),
        ).toMatchObject({ status: "loaded" });
        expect(yield* page.evaluate("posthog.featureFlags.getFlags()")).toEqual(
          [],
        );
      }),
    );
  });
});
