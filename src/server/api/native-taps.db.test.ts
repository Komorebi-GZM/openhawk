import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { MAX_EVENT_BYTES } from "../ingest/decode-body.ts";
import { jsonBytes } from "../lib/bytes.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import { foldedApi } from "../testing/captured.ts";
import { onEachDatabase } from "../testing/databases.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { addProject } from "../testing/projects.ts";

const TOKEN = "phc_taps";
const KEY = "phx_taps";

const answered = Schema.decodeUnknownSync(
  Schema.Struct({ results: Schema.Array(Schema.Unknown) }),
);
const listed = Schema.decodeUnknownSync(
  Schema.Struct({
    results: Schema.Array(Schema.Struct({ elements_chain: Schema.String })),
  }),
);

const started = Effect.gen(function* () {
  yield* addProject(TOKEN, { settings: {} });
  yield* addKey(KEY);
  const api = yield* foldedApi(bucketReplayStore(memoryBucket()));
  const headers = {
    authorization: `Bearer ${KEY}`,
    "content-type": "application/json",
  };
  const at = new Date(Date.now() - 60_000).toISOString();
  return {
    send: (batch: readonly Readonly<Record<string, unknown>>[]) =>
      Effect.gen(function* () {
        const { status } = yield* api.call("/batch/", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            api_key: TOKEN,
            batch: batch.map((properties, index) => ({
              event: "$autocapture",
              distinct_id: `d${index + 1}`,
              timestamp: at,
              properties,
            })),
          }),
        });
        expect(status).toBe(200);
        yield* api.fold;
      }),
    sql: (query: string) =>
      Effect.map(
        api.call("/api/projects/1/query/", {
          method: "POST",
          headers,
          body: JSON.stringify({ query: { kind: "HogQLQuery", query } }),
        }),
        ({ body }) => answered(body).results,
      ),
    list: Effect.map(
      api.call("/api/projects/1/events/", { headers }),
      ({ body }) => listed(body).results.map((row) => row.elements_chain),
    ),
  };
});

const BUY =
  'BuyButton:attr__href="/buy"href="/buy"nth-child="0"nth-of-type="0"text="Buy";App:nth-child="0"nth-of-type="0"';

onEachDatabase("taps from a phone app", (it) => {
  it.effect("are found by what was tapped", () =>
    Effect.gen(function* () {
      const api = yield* started;
      yield* api.send([
        {
          $elements: [
            { tag_name: "BuyButton", $el_text: "Buy", attr__href: "/buy" },
            { tag_name: "App" },
          ],
        },
        { $elements: [], $elements_chain: 'a:text="Sent"' },
        { plan: "pro" },
      ]);
      expect(
        yield* api.sql(
          "select distinct_id, elements_chain, elements_chain_href, properties.$elements from events order by distinct_id",
        ),
      ).toEqual([
        ["d1", BUY, "/buy", null],
        ["d2", 'a:text="Sent"', "", "[]"],
        ["d3", "", "", null],
      ]);
      expect(
        yield* api.sql(
          `select distinct_id from events where elements_chain ilike '%text="buy"%'`,
        ),
      ).toEqual([["d1"]]);
      expect(new Set(yield* api.list)).toEqual(
        new Set(["", BUY, 'a:text="Sent"']),
      );
    }),
  );

  it.effect("are stored whole when their chain would be too large", () =>
    Effect.gen(function* () {
      const api = yield* started;
      const $elements = Array.from({ length: 100_000 }, () => ({}));
      expect(jsonBytes($elements)).toBeLessThan(MAX_EVENT_BYTES);
      yield* api.send([{ $elements }, { $elements: [{ tag_name: "App" }] }]);
      expect(
        yield* api.sql(
          "select distinct_id, elements_chain from events order by distinct_id",
        ),
      ).toEqual([
        ["d1", ""],
        ["d2", 'App:nth-child="0"nth-of-type="0"'],
      ]);
    }),
  );
});
