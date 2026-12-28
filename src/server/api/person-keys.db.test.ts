import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { WebCryptoLayer } from "../lib/crypto.ts";
import { identityState, joinable } from "../storage/identity-log.ts";
import { personUuid } from "../storage/person-identity.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import { foldedApi } from "../testing/captured.ts";
import { onEachDatabase, portableSql } from "../testing/databases.ts";
import { publish, withWriter } from "../testing/identity-lake.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { addProject } from "../testing/projects.ts";

const People = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      uuid: Schema.String,
      distinct_ids: Schema.Array(Schema.String),
    }),
  ),
});
const Rows = Schema.Struct({
  results: Schema.Array(Schema.Array(Schema.Unknown)),
});

const uuidOf = (distinctId: string) =>
  Effect.provide(personUuid(1, distinctId, 0), WebCryptoLayer);

const openProject = Effect.gen(function* () {
  yield* addProject("phc_a");
  yield* addKey("phx_k");
  const api = yield* foldedApi(bucketReplayStore(memoryBucket()));
  const call = (
    path: string,
    method: "DELETE" | "GET" | "POST",
    body?: unknown,
  ) =>
    api.call(`/api/projects/1/${path}`, {
      method,
      headers: { authorization: "Bearer phx_k" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const send = (
    ...batch: readonly (readonly [string, string, Record<string, unknown>?])[]
  ) =>
    Effect.gen(function* () {
      const { status } = yield* api.call("/batch/", {
        method: "POST",
        body: JSON.stringify({
          api_key: "phc_a",
          batch: batch.map(([event, distinct_id, properties = {}]) => ({
            event,
            distinct_id,
            properties,
          })),
        }),
      });
      expect(status).toBe(200);
      yield* api.fold;
    });
  const personOf = (distinctId: string) =>
    Effect.gen(function* () {
      const { body } = yield* call(
        `persons/?distinct_id=${encodeURIComponent(distinctId)}`,
        "GET",
      );
      const { results } = yield* Schema.decodeUnknownEffect(People)(body);
      expect(results).toHaveLength(1);
      return results[0]?.uuid ?? "";
    });
  const settled = (request: ReturnType<typeof call>) =>
    Effect.gen(function* () {
      const { status } = yield* request;
      expect(status).toBe(202);
      yield* Effect.promise(
        () =>
          new Promise((resolve) => {
            setTimeout(resolve, 5);
          }),
      );
    });
  const erase = (distinctId: string, options = "") =>
    Effect.gen(function* () {
      const person = yield* personOf(distinctId);
      yield* settled(call(`persons/${person}/${options}`, "DELETE"));
      return person;
    });
  const eraseIds = (distinctIds: readonly string[]) =>
    settled(
      call("persons/bulk_delete/", "POST", { distinct_ids: distinctIds }),
    );
  const sql = (query: string) =>
    Effect.gen(function* () {
      const { status, body } = yield* call("query/", "POST", {
        query: { kind: "HogQLQuery", query },
      });
      expect(status, JSON.stringify(body)).toBe(200);
      return (yield* Schema.decodeUnknownEffect(Rows)(body)).results;
    });
  return { send, personOf, erase, eraseIds, sql };
});

const VISITORS =
  "select distinct_id, person_id, count() from events where event = 'visit' group by distinct_id, person_id order by distinct_id, person_id";

onEachDatabase("A person's key", (it) => {
  it.effect("keeps a person's ID sent as a distinct ID apart", () =>
    Effect.gen(function* () {
      const { send, personOf, erase, sql } = yield* openProject;
      yield* send(["$identify", "ann"], ["visit", "ann"]);
      const before = yield* erase("ann");
      yield* send(["$identify", "ann"], ["visit", "ann"]);
      const ann = yield* personOf("ann");
      yield* send(["$identify", ann], ["visit", ann]);
      const bob = yield* personOf(ann);
      expect(new Set([before, ann, bob]).size).toBe(3);

      const visitors = yield* sql(VISITORS);
      expect(visitors).toHaveLength(3);
      expect(visitors).toEqual(
        expect.arrayContaining([
          ["ann", before, 1],
          ["ann", ann, 1],
          [ann, bob, 1],
        ]),
      );
      expect(
        yield* sql("select count(distinct person_id) from events"),
      ).toEqual([[3]]);
      for (const [person, distinctId] of [
        [ann, "ann"],
        [bob, ann],
      ]) {
        expect(
          yield* sql(
            `select distinct_id, count() from events where event = 'visit' and person_id = '${person}' group by distinct_id`,
          ),
        ).toEqual([[distinctId, 1]]);
      }
    }),
  );

  it.effect(
    "follows merges, aliases and erasing, before and after it's published",
    () =>
      withWriter((writer) =>
        Effect.gen(function* () {
          const { send, personOf, erase, eraseIds, sql } = yield* openProject;
          yield* send(
            ...Array.from(
              { length: 300 },
              (_unused, index) =>
                [
                  "$identify",
                  `user${index}`,
                  { $anon_distinct_id: `anon${index}` },
                ] as const,
            ),
          );
          yield* send(["visit", "a1"], ["visit", "b1"], ["visit", "back"]);
          yield* send(
            ["$identify", "user", { $anon_distinct_id: "a1" }],
            ["$create_alias", "user", { alias: "c1" }],
            ["$merge_dangerously", "user", { alias: "b1" }],
          );
          yield* send(["visit", "user"], ["visit", "c1"]);
          const user = yield* personOf("user");
          const gone = yield* erase("back");
          yield* send(["visit", "back"]);
          const back = yield* personOf("back");
          yield* send(["$identify", back, { $anon_distinct_id: "back" }]);
          yield* send(["visit", back], ["visit", "d:back"]);
          yield* send(["visit", "quiet", { $process_person_profile: false }]);
          yield* eraseIds(["quiet"]);
          const quiet = yield* uuidOf("quiet");
          expect(
            yield* portableSql(
              "select distinct_id from basin_identity_outbox where distinct_id = 'd:back'",
            ),
          ).toEqual([]);
          expect(yield* personOf(back)).toBe(back);
          const prefixed = yield* personOf("d:back");
          const visitors = [
            ["a1", user, 1],
            ["b1", user, 1],
            ["back", gone, 1],
            ["back", back, 1],
            ["c1", user, 1],
            ["user", user, 1],
            [back, back, 1],
            ["d:back", prefixed, 1],
            ["quiet", quiet, 1],
          ] as const;
          expect(yield* sql(VISITORS)).toEqual(
            expect.arrayContaining([...visitors]),
          );
          expect(yield* sql(VISITORS)).toHaveLength(visitors.length);

          expect(yield* publish(writer)).toBe("published");
          expect(joinable(yield* identityState(1))).toBe(true);
          expect(yield* sql(VISITORS)).toEqual(
            expect.arrayContaining([...visitors]),
          );
          expect(yield* sql(VISITORS)).toHaveLength(visitors.length);

          yield* send(["$merge_dangerously", "user", { alias: "back" }]);
          const erased = yield* erase("user");
          expect(erased).toBe(user);
          yield* erase("d:back", "?keep_person=true&delete_events=true");
          yield* send(["visit", "a1"], ["visit", back], ["visit", "d:back"]);
          const [a1, returned] = [yield* personOf("a1"), yield* personOf(back)];
          const after = [
            ["a1", user, 1],
            ["a1", a1, 1],
            ["b1", user, 1],
            ["back", gone, 1],
            ["back", user, 1],
            ["c1", user, 1],
            ["user", user, 1],
            [back, user, 1],
            [back, returned, 1],
            ["d:back", prefixed, 1],
            ["quiet", quiet, 1],
          ] as const;
          for (const step of ["waiting", "published"]) {
            const rows = yield* sql(VISITORS);
            expect(rows, step).toEqual(expect.arrayContaining([...after]));
            expect(rows, step).toHaveLength(after.length);
            expect(
              yield* sql(
                "select count(distinct person_id) from events where event = 'visit'",
              ),
              step,
            ).toEqual([[6]]);
            if (step === "waiting") {
              expect(yield* publish(writer)).toBe("published");
              const state = yield* identityState(1);
              expect(state?.published).toBe(state?.head);
            }
          }
        }),
      ),
    120_000,
  );
});
