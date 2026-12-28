import { PgClient } from "@effect/sql-pg";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { deletePersons } from "../api/person-deletion.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { event, pages, resetFold } from "../testing/fold-pages.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { bucketReplayStore, ReplayStore } from "./replay-store.ts";

// posthog-foss e7c70865 rust/personhog-identity/src/storage/postgres/resolve.rs:91-93, stub_create.rs:180-184, 254-296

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

const afterCutoff = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

const people = Effect.gen(function* readPeople() {
  const sql = yield* PgClient.PgClient;
  return yield* sql<{
    readonly distinct_id: string;
    readonly email: string | null;
  }>`
    select d.distinct_id, p.properties->>'email' as email
    from person_distinct_ids d join persons p on p.id = d.person_id
    order by d.distinct_id`;
});

const setup = Effect.gen(function* setupErased() {
  const sql = yield* PgClient.PgClient;
  yield* resetFold(sql);
  const commit = pages(sql);
  expect(
    yield* commit([event(1, "click", "a", { $set: { plan: "paid" } })]),
  ).toBe(true);
  const original = event(2, "click", "a", { $set: { email: "a@example.com" } });
  const retry = { ...original, received_at: afterCutoff(), request_index: 9 };
  expect((yield* erase(["a"])).persons_deleted).toBe(1);
  expect(yield* people).toEqual([]);
  return { commit, original, retry };
});

const reborn = [{ distinct_id: "a", email: "a@example.com" }];

layer(Layer.merge(adminLayer, WebCryptoLayer), { excludeTestServices: true })(
  "erasure and a retry of an erased event",
  (it) => {
    it.effect("stays erased when the original is folded before its retry", () =>
      Effect.gen(function* () {
        const { commit, original, retry } = yield* setup;
        expect(yield* commit([original])).toBe(true);
        expect(yield* commit([retry])).toBe(true);
        expect(yield* people).toEqual([]);
      }),
    );

    it.effect(
      "recreates the person from a retry folded on a page before its original, as PostHog does",
      () =>
        Effect.gen(function* () {
          const { commit, original, retry } = yield* setup;
          expect(yield* commit([retry])).toBe(true);
          expect(yield* commit([original])).toBe(true);
          expect(yield* people).toEqual(reborn);
        }),
    );

    it.effect(
      "recreates the person from a retry ahead of its original in one page, as PostHog does",
      () =>
        Effect.gen(function* () {
          const { commit, original, retry } = yield* setup;
          expect(yield* commit([retry, original])).toBe(true);
          expect(yield* people).toEqual(reborn);
        }),
    );
  },
);
