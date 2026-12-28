import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { deletePersons } from "../api/person-deletion.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { clocksMovedOn } from "../testing/identity-build-db.ts";
import { read, reset } from "../testing/identity-publisher-db.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { idsOf, personOf } from "../testing/person-writes-fixture.ts";
import { sinkLayer, write as send } from "../testing/persons-fixture.ts";
import { bucketReplayStore, ReplayStore } from "./replay-store.ts";

const write = (batch: readonly IngestEvent[]) =>
  send(batch).pipe(Effect.provide(sinkLayer));

const erase = (distinctIds: readonly string[]) =>
  deletePersons(
    1,
    { distinctIds },
    { deleteEvents: true, keepPerson: false, deleteRecordings: false },
  ).pipe(
    Effect.provide(
      Layer.succeed(ReplayStore, bucketReplayStore(memoryBucket())),
    ),
  );

let counter = 0;
const event = (
  name: string,
  distinctId: string,
  properties: Record<string, unknown>,
  receivedAt: Date,
): IngestEvent => {
  counter += 1;
  return {
    token: "phc_test",
    uuid: `0193f6d2-7c1e-7000-8000-${String(counter).padStart(12, "0")}`,
    event: name,
    distinctId,
    properties,
    timestamp: new Date(receivedAt.getTime() - 1000).toISOString(),
    receivedAt: receivedAt.toISOString(),
  };
};
const ago = (ms: number) => new Date(Date.now() - ms);

const VISIBLE = "SELECT distinct_id, uuid FROM events ORDER BY distinct_id";
const visible = Effect.map(read(VISIBLE), (data) =>
  data.rows.map((row) => [String(row["distinct_id"]), String(row["uuid"])]),
);

beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

layer(adminLayer, { excludeTestServices: true })(
  "events folded after an erasure (PostHog parity pins)",
  (it) => {
    // posthog-foss e7c70865 rust/personhog-identity/src/storage/postgres/stub_create.rs:180-296, posthog/dags/deletes.py:279-294
    it.effect(
      "recreates the person from a retry folded before its erased original, and keeps the event hidden on reads",
      () =>
        Effect.gen(function* test() {
          const other = event("$pageview", "b", {}, ago(30_000));
          yield* write([
            event("$pageview", "a", { $set: { plan: "paid" } }, ago(30_000)),
            other,
          ]);
          const original = event(
            "click",
            "a",
            { $set: { email: "a@example.com" } },
            ago(10_000),
          );
          expect((yield* erase(["a"])).persons_deleted).toBe(1);
          yield* clocksMovedOn;
          yield* write([{ ...original, receivedAt: new Date().toISOString() }]);
          yield* write([original]);
          expect((yield* personOf("a"))?.properties).toMatchObject({
            email: "a@example.com",
          });
          expect((yield* personOf("a"))?.properties).not.toHaveProperty("plan");
          expect(yield* visible).toEqual([["b", other.uuid]]);
        }),
    );

    // posthog-foss e7c70865 rust/personhog-identity/src/service/merge.rs:413-421, 658-716
    it.effect(
      "refuses a late alias link to an erased id and leaves the other person un-erased",
      () =>
        Effect.gen(function* test() {
          const kept = event(
            "$pageview",
            "c",
            { $set: { plan: "free" } },
            ago(30_000),
          );
          yield* write([
            event(
              "$pageview",
              "a",
              { $set: { email: "a@example.com" } },
              ago(30_000),
            ),
            kept,
          ]);
          const link = event(
            "$identify",
            "a",
            { $anon_distinct_id: "c", $set: { email: "a@example.com" } },
            ago(10_000),
          );
          expect((yield* erase(["a"])).persons_deleted).toBe(1);
          yield* clocksMovedOn;
          yield* write([link]);
          expect(yield* personOf("a")).toBeUndefined();
          expect(yield* idsOf("c")).toEqual(["c"]);
          expect((yield* personOf("c"))?.properties).toMatchObject({
            plan: "free",
          });
          expect((yield* personOf("c"))?.properties).not.toHaveProperty(
            "email",
          );
          expect(yield* visible).toEqual([["c", kept.uuid]]);
        }),
    );
  },
);
