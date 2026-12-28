import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import {
  OLD,
  buildMatchesPg,
  call,
  fresh,
  ownerId,
  clocksMovedOn,
  publish,
  read,
  record,
  reset,
  seedMerged,
  status,
  visible,
  withCatalog,
  write,
} from "../testing/identity-build-db.ts";
import { event, query } from "../testing/persons-fixture.ts";
import { sentRows } from "../testing/projected-stream.ts";
import {
  DELTA_FENCE_LIMIT,
  DELTA_KEY_LIMIT,
  aliasStates,
} from "./identity-log.ts";
import { personKeyEntries } from "./person-identity.ts";

beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "identity build",
  (it) => {
    it.effect(
      "flags overrides over the delta cap as stale and fails closed on fences over theirs",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* seedMerged(300);
            sentRows.push(
              record(1, "x1", OLD),
              record(2, "u1", OLD),
              record(3, "x2", OLD),
            );
            yield* publish(writer);
            const unique = Effect.map(
              read("SELECT count(DISTINCT person_key) AS n FROM events"),
              (data) => Number(data.rows[0]?.["n"]),
            );
            expect(yield* unique).toBe(3);
            yield* query(`
            insert into person_distinct_ids (project_id, distinct_id, person_id)
            select 1, 'x' || i, md5('p1')::uuid from generate_series(1, ${DELTA_KEY_LIMIT + 1}) i`);
            const stale = yield* read(
              "SELECT count(DISTINCT person_key) AS n FROM events",
            );
            expect(stale).toMatchObject({
              identity: { stale: true, pending: DELTA_KEY_LIMIT + 1 },
            });
            expect(Number(stale.rows[0]?.["n"])).toBe(3);
            const api = yield* call("/1/query/", {
              method: "POST",
              body: {
                query: {
                  kind: "HogQLQuery",
                  query: "SELECT count(DISTINCT person_id) AS n FROM events",
                },
              },
            });
            expect(api.status).toBe(200);
            expect(api.body).toMatchObject({ results: [[3]] });
            expect(
              yield* read("SELECT count(*) AS n FROM events"),
            ).not.toHaveProperty("identity");
            yield* query(`
            insert into basin_erasure (project_id, distinct_id, cutoff_received_at)
            select 1, 'x' || i, now() from generate_series(1, ${DELTA_FENCE_LIMIT + 1}) i`);
            expect(yield* status("SELECT count(*) AS n FROM events")).toBe(503);
            yield* publish(writer);
            expect(yield* status("SELECT count(*) AS n FROM events")).toBe(200);
            expect(yield* unique).toBe(1);
            expect(yield* visible).toEqual([record(2, "u1", OLD).uuid]);
          }),
        ),
      180_000,
    );

    it.effect(
      "serves over 2,000 multi-id profiles once a build is published",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* query(`
            insert into persons (id, project_id, root_distinct_id, root_generation)
            select md5('root' || i)::uuid, 1, 'root-' || i, 0
            from generate_series(1, 2500) i`);
            yield* query(`
            insert into person_distinct_ids (project_id, distinct_id, person_id)
            select 1, d, md5('root' || i)::uuid from generate_series(1, 2500) i,
              lateral (values ('root-' || i), ('root-' || i || '-b')) v(d)`);
            for (let index = 1; index <= 2500; index += 1) {
              sentRows.push(
                record(2 * index, `root-${index}`, OLD),
                record(2 * index + 1, `root-${index}-b`, OLD),
              );
            }
            expect(
              yield* status(
                "SELECT count(DISTINCT person_key) AS n FROM events",
              ),
            ).toBe(503);
            yield* publish(writer);
            const unique = yield* read(
              "SELECT count(DISTINCT person_key) AS n FROM events",
            );
            expect(Number(unique.rows[0]?.["n"])).toBe(2500);
            const keys = yield* read(
              "SELECT distinct_id, person_key FROM events WHERE distinct_id IN ('root-7', 'root-7-b') ORDER BY distinct_id",
            );
            expect(keys.rows).toEqual([
              { distinct_id: "root-7", person_key: "d:root-7" },
              { distinct_id: "root-7-b", person_key: "d:root-7" },
            ]);
            yield* buildMatchesPg;
          }),
        ),
      180_000,
    );

    it.effect(
      "computes alias states like personKeyEntries, including generations",
      () =>
        Effect.gen(function* test() {
          yield* write([event("$pageview", "erin")]);
          for (let round = 0; round < 2; round += 1) {
            const owner = yield* ownerId("erin");
            yield* clocksMovedOn;
            expect(
              (yield* call(`/1/persons/${owner}/`, { method: "DELETE" }))
                .status,
            ).toBe(202);
            yield* clocksMovedOn;
            yield* write([fresh(event("$pageview", "erin"))]);
          }
          const entries = (yield* personKeyEntries(1)) ?? [];
          const states = yield* aliasStates(1, ["erin", "nobody"]);
          expect(
            states.find((state) => state.distinctId === "erin")?.entry,
          ).toEqual(entries.find((entry) => entry.distinctId === "erin"));
          expect(
            states.find((state) => state.distinctId === "erin")?.entry?.retired,
          ).toHaveLength(2);
          expect(states.find((state) => state.distinctId === "nobody")).toEqual(
            {
              distinctId: "nobody",
              entry: null,
              cutoff: null,
            },
          );
        }),
    );
  },
);
