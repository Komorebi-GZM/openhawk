import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import type { IngestEvent } from "../ingest/envelope.ts";
import { adminLayer } from "../testing/admin-database.ts";
import {
  hook,
  inArchive,
  once,
  publish,
  read,
  reset as resetPublisher,
  seedMerged,
  status as statusOf,
  withCatalog,
} from "../testing/identity-publisher-db.ts";
import { hashedKey } from "../testing/keys.ts";
import {
  event,
  query,
  sinkLayer,
  write as send,
} from "../testing/persons-fixture.ts";
import { identityDelta, identityState, joinable } from "./identity-log.ts";

const write = (batch: readonly IngestEvent[]) =>
  send(batch, { replay: true }).pipe(Effect.provide(sinkLayer));
const reset = Effect.gen(function* resetTest() {
  yield* resetPublisher;
  yield* query(
    `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'test', '${yield* hashedKey("phx_test_key")}')`,
  );
});
beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

const outbox = query<{ total: string; max: string | null }>(
  "select count(*)::text as total, max(seq)::text as max from basin_identity_outbox where project_id = 1",
);
const delta = (published: number) =>
  inArchive(Effect.suspend(() => identityDelta(1, published)));
const KEYS =
  "SELECT person_key, count(*) AS n FROM events GROUP BY person_key ORDER BY person_key";

layer(adminLayer, { excludeTestServices: true })(
  "identity outbox and eventually consistent reads",
  (it) => {
    it.effect(
      "the publisher advances published past every outbox seq, empties the delta, and keeps the rows",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* seedMerged(300);
            const seeded = (yield* outbox)[0];
            expect(Number(seeded?.total)).toBe(300);
            const before = yield* identityState(1);
            expect(before?.published).toBe(0);
            expect((yield* delta(0))?.pending).toBe(300);
            yield* publish(writer);
            const after = yield* identityState(1);
            expect(after?.published).toBe(after?.head);
            expect(after?.published).toBe(Number(seeded?.max));
            expect(joinable(after)).toBe(true);
            const drained = yield* delta(after?.published ?? -1);
            expect(drained).toMatchObject({
              keys: [],
              erased: [],
              fences: [],
              pending: 0,
            });
            expect(yield* outbox).toEqual(seeded === undefined ? [] : [seeded]);
            yield* query(
              "insert into person_distinct_ids (project_id, distinct_id, person_id) values (1, 'late', md5('p1')::uuid)",
            );
            const moved = yield* identityState(1);
            expect(moved?.head).toBeGreaterThan(after?.published ?? 0);
            expect(
              (yield* delta(after?.published ?? -1))?.keys?.map(
                (entry) => entry.distinctId,
              ),
            ).toEqual(["late"]);
            yield* publish(writer);
            const last = yield* identityState(1);
            expect(last?.published).toBe(moved?.head);
            expect((yield* delta(last?.published ?? -1))?.pending).toBe(0);
            expect(Number((yield* outbox)[0]?.total)).toBe(301);
            yield* query(
              "update person_distinct_ids set person_id = md5('p2')::uuid where project_id = 1 and distinct_id = 'late'",
            );
            expect(Number((yield* outbox)[0]?.total)).toBe(301);
            yield* publish(writer);
            expect(
              (yield* delta((yield* identityState(1))?.published ?? -1))
                ?.pending,
            ).toBe(0);
          }),
        ),
      180_000,
    );

    it.effect("publishes a person's IDs again when their root changes", () =>
      withCatalog((_catalog, writer) =>
        Effect.gen(function* test() {
          yield* seedMerged(3);
          yield* publish(writer);
          const before = yield* identityState(1);
          expect((yield* delta(before?.published ?? -1))?.pending).toBe(0);
          yield* query(
            "update persons set root_generation = root_generation + 1 where id = md5('p1')::uuid",
          );
          const ids = yield* query<{ id: string }>(
            "select distinct_id as id from person_distinct_ids where person_id = md5('p1')::uuid order by 1",
          );
          const keys = (yield* delta(before?.published ?? -1))?.keys ?? [];
          expect(ids).not.toEqual([]);
          expect(keys.map((entry) => entry.distinctId).toSorted()).toEqual(
            ids.map((row) => row.id).toSorted(),
          );
        }),
      ),
    );

    it.effect(
      "serves a read across a merge committed during it (no 503), and reruns one whose erasure fence moved",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* seedMerged(300);
            yield* write([
              event("$pageview", "a1"),
              event("$pageview", "u2"),
              event("$pageview", "zed"),
            ]);
            yield* publish(writer);
            expect(joinable(yield* identityState(1))).toBe(true);
            const before = (yield* read(KEYS)).rows;
            expect(
              before.map((row) => [row["person_key"], Number(row["n"])]),
            ).toEqual([
              ["d:u1", 1],
              ["d:u2", 1],
              ["d:zed", 1],
            ]);
            const during = yield* statusOf(KEYS, {
              beforePin: Effect.void,
              beforeLakeQuery: yield* hook(
                once(
                  query(
                    "update person_distinct_ids set person_id = md5('p1')::uuid where project_id = 1 and distinct_id = 'zed'",
                  ).pipe(Effect.asVoid),
                ),
              ),
            });
            expect(during).toBe(200);
            expect(
              (yield* read(KEYS)).rows.map((row) => [
                row["person_key"],
                Number(row["n"]),
              ]),
            ).toEqual([
              ["d:u1", 2],
              ["d:u2", 1],
            ]);
            expect(
              yield* statusOf(KEYS, {
                beforePin: Effect.void,
                beforeLakeQuery: yield* hook(
                  once(
                    query(
                      "insert into basin_erasure (project_id, distinct_id, cutoff_received_at) values (1, 'u2', now())",
                    ).pipe(Effect.asVoid),
                  ),
                ),
              }),
            ).toBe(200);
            expect(
              (yield* read(KEYS)).rows.map((row) => [
                row["person_key"],
                Number(row["n"]),
              ]),
            ).toEqual([["d:u1", 2]]);
            expect(yield* query("select 1 from basin_identity_pins")).toEqual(
              [],
            );
          }),
        ),
      180_000,
    );
  },
);
