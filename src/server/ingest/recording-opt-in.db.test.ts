import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Predicate } from "effect";

import { bucketReplayStore } from "../storage/replay-store.ts";
import { adminLayer } from "../testing/admin-database.ts";
import type { Sent } from "../testing/app.ts";
import * as app from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { listed, ORG_ID } from "../testing/users.ts";

const SESSION = "0190a6f1-0000-7000-8000-000000000001";

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const owner = { database: adminLayer, members: [listed("olive", "owner")] };

const patch = (settings: object) =>
  Effect.map(
    app.call(
      "/api/projects/1/",
      {
        method: "PATCH",
        headers: { authorization: "Bearer phx_owner" },
        body: JSON.stringify(settings),
      },
      owner,
    ),
    (answer) => answer.status,
  );

const json = (path: string, sent: Sent = {}) =>
  Effect.map(
    app.call(path, sent, { database: adminLayer }),
    (answer) => answer.body,
  );

const recordingOf = (body: unknown): unknown =>
  Predicate.isObject(body) && "sessionRecording" in body
    ? body["sessionRecording"]
    : undefined;

const flags = (path: string, headers: Record<string, string>) =>
  json(path, {
    method: "POST",
    headers,
    body: JSON.stringify({ token: "phc_one", distinct_id: "u" }),
  });

const recordingsWith = Effect.fnUntraced(function* recordingsWith(
  headers: Record<string, string>,
) {
  const script = yield* app.call(
    "/array/phc_one/config.js",
    { headers },
    { database: adminLayer },
  );
  const configured = /config: (?<config>.*),\n/u.exec(script.text)?.groups?.[
    "config"
  ];
  const scripted: unknown = JSON.parse(configured ?? "{}");
  return [
    recordingOf(yield* json("/array/phc_one/config", { headers })),
    recordingOf(scripted),
    recordingOf(yield* flags("/flags/?v=2&config=true", headers)),
    recordingOf(yield* flags("/flags/", headers)),
  ];
});

const sessionRecordings = recordingsWith({});
const recordingsFrom = (origin: string) => recordingsWith({ origin });

const saveMasking = (masking: unknown) =>
  patch({
    session_recording_opt_in: true,
    session_recording_masking_config: masking,
  });

const sendReplay = Effect.gen(function* sendReplay() {
  const bucket = memoryBucket();
  const replays = bucketReplayStore(bucket);
  const answer = yield* app.call(
    "/s/",
    {
      method: "POST",
      body: JSON.stringify({
        api_key: "phc_one",
        batch: [
          {
            event: "$snapshot",
            properties: {
              distinct_id: "u",
              $session_id: SESSION,
              $window_id: "w",
              $snapshot_data: [
                {
                  type: 4,
                  timestamp: Date.now(),
                  data: { href: "https://shop.test/" },
                },
              ],
            },
          },
        ],
      }),
    },
    { database: adminLayer, replays },
  );
  const rows = yield* query<{ count: number }>(
    "select count(*)::int as count from session_recordings",
  );
  return {
    status: answer.status,
    recordings: rows[0]?.count,
    blocks: bucket.objects.size,
  };
});

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* query("truncate api_keys, projects restart identity cascade");
    yield* query(
      "insert into projects (token, name) values ('phc_one', 'one')",
    );
    yield* query(
      `insert into api_keys (name, secret_hash, owner_id, org_id) values ('k', '${yield* hashedKey("phx_owner")}', 'olive', '${ORG_ID}')`,
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(Layer.merge(adminLayer, app.testApp), {
  excludeTestServices: true,
})("recording opt-in", (it) => {
  it.effect(
    "records nothing for a project that hasn't turned recording on, as in PostHog",
    () =>
      Effect.gen(function* test() {
        expect(yield* sessionRecordings).toEqual([false, false, false, false]);
        expect(yield* sendReplay).toEqual({
          status: 200,
          recordings: 0,
          blocks: 0,
        });
      }),
  );

  it.effect("records a project once it turns recording on", () =>
    Effect.gen(function* test() {
      expect(yield* patch({ session_recording_opt_in: true })).toBe(200);
      for (const config of yield* sessionRecordings) {
        expect(config).toMatchObject({
          endpoint: "/s/",
          consoleLogRecordingEnabled: true,
        });
      }
      expect(yield* sendReplay).toEqual({
        status: 200,
        recordings: 1,
        blocks: 1,
      });
    }),
  );

  it.effect(
    "tells the SDK not to record when session_recording_opt_in is off",
    () =>
      Effect.gen(function* test() {
        expect(yield* patch({ session_recording_opt_in: false })).toBe(200);
        expect(yield* sessionRecordings).toEqual([false, false, false, false]);
      }),
  );

  it.effect("stores no replay when session_recording_opt_in is off", () =>
    Effect.gen(function* test() {
      expect(yield* patch({ session_recording_opt_in: false })).toBe(200);
      expect(yield* sendReplay).toEqual({
        status: 200,
        recordings: 0,
        blocks: 0,
      });
    }),
  );

  it.effect("records again when session_recording_opt_in is turned on", () =>
    Effect.gen(function* test() {
      expect(yield* patch({ session_recording_opt_in: false })).toBe(200);
      expect(yield* patch({ session_recording_opt_in: true })).toBe(200);
      for (const config of yield* sessionRecordings) {
        expect(config).toMatchObject({ endpoint: "/s/" });
      }
      expect(yield* sendReplay).toEqual({
        status: 200,
        recordings: 1,
        blocks: 1,
      });
    }),
  );

  it.effect("refuses a linked flag and unreadable trigger groups", () =>
    Effect.gen(function* test() {
      expect(yield* patch({ session_recording_opt_in: true })).toBe(200);
      expect(
        yield* patch({ session_recording_linked_flag: { id: 1, key: "beta" } }),
      ).toBe(400);
      expect(
        yield* patch({ session_recording_trigger_groups: { groups: "all" } }),
      ).toBe(400);
      for (const config of yield* sessionRecordings) {
        expect(config).toMatchObject({ endpoint: "/s/", version: 1 });
      }
    }),
  );

  it.effect("applies saved recording domains to every config answer", () =>
    Effect.gen(function* test() {
      expect(
        yield* patch({
          session_recording_opt_in: true,
          recording_domains: ["https://shop.test"],
        }),
      ).toBe(200);
      expect(yield* sessionRecordings).toEqual([false, false, false, false]);
      for (const config of yield* recordingsFrom("https://shop.test")) {
        expect(config).toMatchObject({ endpoint: "/s/" });
      }
    }),
  );

  it.effect("still stores analytics events when recording is off", () =>
    Effect.gen(function* test() {
      expect(yield* patch({ session_recording_opt_in: false })).toBe(200);
      const answer = yield* app.call(
        "/e/",
        {
          method: "POST",
          body: JSON.stringify({
            api_key: "phc_one",
            event: "$pageview",
            distinct_id: "u",
          }),
        },
        { database: adminLayer },
      );
      expect(answer.status).toBe(200);
      const rows = yield* query<{ count: number }>(
        "select count(*)::int as count from basin_receipts",
      );
      expect(rows[0]?.count).toBe(1);
      expect(
        yield* query(
          "select project_id::int, event, count::int as total from event_counts",
        ),
      ).toEqual([{ project_id: 1, event: "$pageview", total: 1 }]);
    }),
  );

  it.effect("records console logs only when capture_console_log_opt_in", () =>
    Effect.gen(function* test() {
      expect(yield* patch({ session_recording_opt_in: true })).toBe(200);
      expect(yield* patch({ capture_console_log_opt_in: false })).toBe(200);
      for (const config of yield* sessionRecordings) {
        expect(config).toMatchObject({ consoleLogRecordingEnabled: false });
      }
      expect(yield* patch({ capture_console_log_opt_in: true })).toBe(200);
      for (const config of yield* sessionRecordings) {
        expect(config).toMatchObject({ consoleLogRecordingEnabled: true });
      }
    }),
  );

  it.effect("keeps mobile masking when only web masking is saved", () =>
    Effect.gen(function* test() {
      const mobile = { maskAllText: true, maskAllImages: true };
      expect(yield* saveMasking({ mobile })).toBe(200);
      expect(yield* saveMasking({ blockSelector: ".card" })).toBe(200);
      expect(yield* saveMasking({ maskAllInputs: "no" })).toBe(400);
      for (const config of yield* sessionRecordings) {
        expect(config).toMatchObject({
          masking: { blockSelector: ".card", mobile },
        });
      }
    }),
  );

  it.effect("sends the project's other recording and capture settings", () =>
    Effect.gen(function* test() {
      expect(
        yield* patch({
          session_recording_opt_in: true,
          session_recording_sample_rate: "0.50",
          session_recording_minimum_duration_milliseconds: 2000,
          session_recording_masking_config: { maskAllInputs: true },
          session_recording_network_payload_capture_config: {
            recordBody: true,
          },
          session_recording_url_trigger_config: [
            { url: "/checkout", matching: "regex" },
          ],
          session_recording_event_trigger_config: ["purchase"],
          session_recording_trigger_match_type_config: "any",
          session_recording_url_blocklist_config: [
            { url: "/admin", matching: "regex" },
          ],
          session_replay_config: { record_canvas: true },
          extra_settings: { recorder_script: "lazy-recorder" },
          capture_performance_opt_in: false,
          autocapture_web_vitals_opt_in: false,
          autocapture_exceptions_opt_in: false,
          autocapture_opt_out: true,
          capture_dead_clicks: true,
          heatmaps_opt_in: false,
        }),
      ).toBe(200);
      const config = yield* json("/array/phc_one/config");
      expect(config).toMatchObject({
        autocaptureExceptions: false,
        autocapture_opt_out: true,
        captureDeadClicks: true,
        capturePerformance: false,
        errorTracking: { autocaptureExceptions: false },
        heatmaps: false,
        sessionRecording: {
          sampleRate: "0.5",
          minimumDurationMilliseconds: 2000,
          masking: { maskAllInputs: true },
          networkPayloadCapture: { recordBody: true },
          urlTriggers: [{ url: "/checkout", matching: "regex" }],
          eventTriggers: ["purchase"],
          triggerMatchType: "any",
          urlBlocklist: [{ url: "/admin", matching: "regex" }],
          recordCanvas: true,
          canvasFps: 3,
          canvasQuality: "0.4",
          scriptConfig: { script: "lazy-recorder" },
          version: 1,
        },
      });
    }),
  );
});
