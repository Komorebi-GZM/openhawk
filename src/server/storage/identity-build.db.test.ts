import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Result } from "effect";
import { HttpClient } from "effect/http";

import { INLINE_THRESHOLD } from "../../identity-log/identity-log.ts";
import { adminLayer } from "../testing/admin-database.ts";
import type { TestApp } from "../testing/app.ts";
import { testApp } from "../testing/app.ts";
import {
  OLD,
  QUERIES,
  buildMatchesPg,
  call,
  fence,
  fresh,
  matchesOracle,
  ownerId,
  clocksMovedOn,
  publish,
  publishOnce,
  read,
  readThrough,
  record,
  requestText,
  reset,
  seedMerged,
  visible,
  withCatalog,
  write,
} from "../testing/identity-build-db.ts";
import { visibleBuildRows } from "../testing/identity-build.ts";
import { issueArchive } from "../testing/issue-archive.ts";
import { event, query } from "../testing/persons-fixture.ts";
import { sentRows } from "../testing/projected-stream.ts";
import { identityState, joinable } from "./identity-log.ts";

const erase = (id: string, events = "") =>
  Effect.gen(function* eraseProfile() {
    const owner = yield* ownerId(id);
    yield* clocksMovedOn;
    expect(
      (yield* call(`/1/persons/${owner}/${events}`, {
        method: "DELETE",
      })).status,
    ).toBe(202);
    yield* clocksMovedOn;
  });

beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "identity build",
  (it) => {
    it.effect(
      "records every write path, so the pinned build equals PostgreSQL",
      () =>
        withCatalog((catalog, writer) =>
          Effect.gen(function* test() {
            yield* seedMerged(300);
            const steps: (() => Effect.Effect<
              unknown,
              unknown,
              PgClient.PgClient | TestApp
            >)[] = [
              () => write([event("$pageview", "a1")]),
              () =>
                write([
                  event("$identify", "user", { $anon_distinct_id: "a1" }),
                ]),
              () =>
                write([
                  event("$identify", "user", { $anon_distinct_id: "a2" }),
                ]),
              () => write([event("$create_alias", "user", { alias: "c1" })]),
              () => write([event("$pageview", "b1")]),
              () =>
                write([event("$merge_dangerously", "user", { alias: "b1" })]),
              () => write([event("$pageview", "erin")]),
              () => erase("erin"),
              () => write([fresh(event("$pageview", "erin"))]),
              () => erase("erin"),
              () => write([fresh(event("$pageview", "erin"))]),
              () => erase("erin"),
              () => write([fresh(event("$pageview", "erin"))]),
              () => erase("user", "?delete_events"),
              () => write([fresh(event("$pageview", "user"))]),
              () =>
                write([
                  fresh(
                    event("$identify", "user", { $anon_distinct_id: "a1" }),
                  ),
                ]),
              () => write([event("$pageview", "solo")]),
            ];
            const kinds = new Set<string>();
            for (const step of steps) {
              yield* step();
              yield* matchesOracle;
              for (const kind of yield* publish(writer, { maxBatches: 3 })) {
                kinds.add(kind);
              }
              yield* buildMatchesPg;
              yield* matchesOracle;
            }
            expect(joinable(yield* identityState(1))).toBe(true);
            const erin = yield* read(
              "SELECT count(DISTINCT person_key) AS n FROM events WHERE distinct_id = 'erin'",
            );
            expect(Number(erin.rows[0]?.["n"])).toBe(4);
            expect(
              yield* query(
                "select distinct_id from basin_identity_outbox where distinct_id = 'solo'",
              ),
            ).toEqual([]);
            expect(catalog.state.commits).toBeGreaterThan(8);
            expect(
              new Set(visibleBuildRows.map((row) => row.build_id)).size,
            ).toBeGreaterThan(1);
            expect(kinds).toContain("published");
          }),
        ),
      180_000,
    );

    it.effect(
      "serves inline and joined reads identically and switches only past the threshold",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* seedMerged(1500, 10);
            for (let index = 1; index <= 1500; index += 7) {
              sentRows.push(
                record(index * 3, `a${index}`, OLD),
                record(index * 3 + 1, `u${index}`, OLD),
              );
            }
            sentRows.push(record(1, "stranger", OLD));
            const queries = [
              ...QUERIES,
              "SELECT person_key, count(*) AS n FROM events GROUP BY person_key ORDER BY person_key",
            ];
            const inline = [];
            for (const text of queries) {
              inline.push((yield* read(text)).rows);
            }
            expect(joinable(yield* identityState(1))).toBe(false);
            yield* publish(writer);
            const state = yield* identityState(1);
            expect(state?.outbox).toBe(INLINE_THRESHOLD + 1);
            expect(joinable(state)).toBe(true);
            for (const [index, text] of queries.entries()) {
              expect((yield* read(text)).rows).toEqual(inline[index]);
            }
            expect(inline[1]?.[0]?.["n"]).toBe(1 + 215);
          }),
        ),
      180_000,
    );

    it.effect(
      "never shows an erasure committed between the snapshot capture and the pointer CAS",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* seedMerged(300);
            sentRows.push(
              record(1, "a1", OLD),
              record(2, "u1", OLD),
              record(3, "a2", OLD),
              record(4, "late", OLD),
            );
            yield* publish(writer);
            const before = yield* identityState(1);
            yield* fence("a3");
            const result = yield* publishOnce(
              writer,
              {},
              {
                afterWrite: Effect.gen(function* race() {
                  yield* fence("a1");
                  yield* query(
                    "insert into person_distinct_ids (project_id, distinct_id, person_id) values (1, 'late', md5('p2')::uuid)",
                  );
                }),
              },
            );
            expect(result.kind).toBe("published");
            const after = yield* identityState(1);
            expect(after?.published).toBe((before?.head ?? 0) + 1);
            expect(after?.head).toBe((before?.head ?? 0) + 3);
            expect(yield* visible).not.toContain(record(1, "a1", OLD).uuid);
            yield* matchesOracle;
            yield* publish(writer);
            yield* buildMatchesPg;
            yield* matchesOracle;
          }),
        ),
      120_000,
    );

    it.effect(
      "review: missing identity build at the joined query",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* seedMerged(300, 3);
            sentRows.push(record(1, "a3", OLD), record(2, "u3", OLD));
            yield* publish(writer);
            const sql = yield* PgClient.PgClient;
            expect(yield* visible).toEqual([record(2, "u3", OLD).uuid]);
            const base = issueArchive(sentRows);
            let armed = true;
            const client = HttpClient.make((request) =>
              Effect.gen(function* forward() {
                const body = requestText(request);
                if (armed && body.includes("receipt_rank")) {
                  armed = false;
                  visibleBuildRows.splice(0);
                }
                return yield* base.client.execute(request);
              }),
            );
            const racing = yield* readThrough(
              sql,
              client,
              base.lake,
              "SELECT uuid FROM events ORDER BY uuid",
            );
            expect(armed).toBe(false);
            expect(Result.isFailure(racing)).toBe(true);
          }),
        ),
      120_000,
    );
  },
);
