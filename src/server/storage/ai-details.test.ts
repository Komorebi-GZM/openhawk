import { expect, it as test, layer } from "@effect/vitest";
import { Effect } from "effect";

import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import * as v1 from "../ingest/capture-v1.test-support.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { EventSink } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { call, testApp } from "../testing/app.ts";
import { logged } from "../testing/logs.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { withAiDetails } from "./ai-details.ts";
import { deliverCapture } from "./pipeline-sink.ts";
import { bucketReplayStore } from "./replay-store.ts";
import { MAX_STREAM_ROW_BYTES, streamRowBytes } from "./stream-record.ts";
import type { StreamRecord } from "./stream-record.ts";

const USED = {
  $ai_model: "gpt-4o",
  $ai_provider: "openai",
  $ai_input_tokens: 1000,
  $ai_output_tokens: 100,
};

const capture = (events: readonly IngestEvent[], rows: StreamRecord[]) =>
  deliverCapture(
    events,
    {
      ids: new Map(events.map(({ token }) => [token, 1])),
      recording: new Set(),
      anonymizing: new Set(),
    },
    false,
    pipelineEventStream({
      send(batch) {
        rows.push(...batch);
        return Promise.resolve();
      },
    }),
    bucketReplayStore(memoryBucket()),
  ).pipe(Effect.provide(WebCryptoLayer), Effect.orDie);

const sentAs = (
  event: string,
  properties: Readonly<Record<string, unknown>>,
): IngestEvent => ({
  token: "project",
  event,
  uuid: v1.UUID_A,
  distinctId: "ann",
  receivedAt: "2026-12-13T00:00:00.000Z",
  timestamp: "2026-12-13T00:00:00.000Z",
  properties,
});

const stored = (...events: readonly IngestEvent[]) =>
  Effect.gen(function* () {
    const rows: StreamRecord[] = [];
    yield* capture(events, rows);
    return rows;
  });

const propertiesOf = (row: StreamRecord | undefined): unknown =>
  JSON.parse(row?.properties ?? "null");

const generation = {
  event: "$ai_generation",
  uuid: v1.UUID_A,
  distinct_id: "ann",
  properties: USED,
};

layer(testApp)((it) => {
  it.effect.each([
    ["/batch/", { api_key: "project", batch: [generation] }],
    ["/capture/", { api_key: "project", ...generation }],
    ["/i/v0/e/", { api_key: "project", ...generation }],
    ["/i/v1/analytics/events", undefined],
  ] as const)("%s stores an AI event with its cost", ([path, sent]) =>
    Effect.gen(function* () {
      const rows: StreamRecord[] = [];
      const sink = EventSink.of({ write: (events) => capture(events, rows) });
      const { status } = yield* call(
        path,
        {
          method: "POST",
          ...(sent === undefined
            ? {
                headers: v1.headers(),
                body: v1.body([v1.event(generation)]),
              }
            : { body: JSON.stringify(sent) }),
        },
        { sink },
      );
      expect(status).toBe(200);
      expect(rows).toHaveLength(1);
      expect(propertiesOf(rows[0])).toMatchObject({
        ...USED,
        $ai_input_cost_usd: 0.0025,
        $ai_output_cost_usd: 0.001,
        $ai_total_cost_usd: 0.0035,
      });
    }),
  );
});

const SENT_COSTS: readonly object[] = [
  { $ai_total_cost_usd: 7 },
  { $ai_total_cost_usd: 0 },
  { $ai_input_cost_usd: 3 },
  { $ai_input_cost_usd: 3, $ai_output_cost_usd: 4, $ai_total_cost_usd: 9 },
  { $ai_input_cost_usd: 3, $ai_output_cost_usd: 4, $ai_total_cost_usd: 0 },
];

test.effect.each(SENT_COSTS)("keeps the cost the sender gave: %j", (given) =>
  Effect.gen(function* () {
    const [row] = yield* stored(
      sentAs("$ai_generation", { ...USED, ...given }),
    );
    expect(propertiesOf(row)).toMatchObject(given);
  }),
);

test.effect("changes only the AI events of a batch", () =>
  Effect.gen(function* () {
    const rows = yield* stored(
      sentAs("click", USED),
      sentAs("$ai_generation", USED),
      sentAs("ai_generation", USED),
    );
    expect(rows.map(({ event }) => event)).toEqual([
      "click",
      "$ai_generation",
      "ai_generation",
    ]);
    expect(rows.map((row) => propertiesOf(row))).toEqual([
      USED,
      expect.objectContaining({ $ai_total_cost_usd: 0.0035 }),
      USED,
    ]);
  }),
);

test.effect("keeps an event as sent if its details don't fit", () =>
  Effect.gen(function* () {
    const [plain] = yield* stored(
      sentAs("#ai_generation", { ...USED, pad: "" }),
    );
    if (plain === undefined) {
      throw new Error("not stored");
    }
    const sent = {
      ...USED,
      pad: "x".repeat(MAX_STREAM_ROW_BYTES - streamRowBytes(plain) - 10),
    };
    const [row] = yield* stored(sentAs("$ai_generation", sent));
    expect(propertiesOf(row)).toEqual(sent);
  }),
);

test.effect("stores AI events with odd values", () =>
  Effect.gen(function* () {
    const odd = [
      null,
      "",
      "x",
      -1,
      1e308,
      true,
      [],
      [null],
      {},
      { total: {} },
      "1e999",
    ];
    const names = [
      ...Object.keys(USED),
      "$ai_total_cost_usd",
      "$ai_input_cost_usd",
      "$ai_output_cost_usd",
      "$ai_input_token_price",
      "$ai_output_token_price",
      "$ai_model_parameters",
      "$ai_input",
      "$ai_output_choices",
      "$ai_usage",
      "$ai_error",
      "$ai_is_error",
      "$ai_ingestion_source",
      "$ai_tools",
    ];
    const events = names.flatMap((name) =>
      odd.map((value) => sentAs("$ai_generation", { ...USED, [name]: value })),
    );
    const rows = yield* stored(
      ...events,
      sentAs("$ai_generation", Object.fromEntries(names.map((x) => [x, {}]))),
      sentAs("$ai_", {}),
    );
    expect(rows).toHaveLength(events.length + 2);
  }),
);

test.effect.each([
  ["fails", () => ({ properties: { $ai_model: "half" } })],
  ["gives a row that can't be stored", undefined],
] as const)("stores an event as sent when the step %s", ([, half]) =>
  logged((lines) =>
    Effect.gen(function* () {
      const event = sentAs("$ai_generation", USED);
      const rows = yield* stored(sentAs("$ai_generation", {}));
      const [row] = yield* withAiDetails(rows, [event], () =>
        Promise.resolve({
          processEvent: (given) => {
            if (half === undefined) {
              return { event: "", properties: given.properties };
            }
            Object.assign(given, half());
            throw new Error("broken");
          },
        }),
      );
      expect(row?.event).toBe("$ai_generation");
      expect(propertiesOf(row)).toEqual(half === undefined ? {} : USED);
      expect(lines).toHaveLength(1);
    }),
  ),
);
