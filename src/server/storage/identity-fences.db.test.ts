import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Result } from "effect";

import type { IngestEvent } from "../ingest/envelope.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { clocksMovedOn } from "../testing/identity-build-db.ts";
import {
  compact,
  inArchive,
  withLake,
  publish,
  publishOnce,
  read,
  reset as resetPublisher,
  seedMerged,
  status as statusOf,
  tryInArchive,
  withCatalog,
} from "../testing/identity-publisher-db.ts";
import { hashedKey } from "../testing/keys.ts";
import {
  event,
  query,
  sinkLayer,
  write as send,
} from "../testing/persons-fixture.ts";
import { readEvents } from "./basin-reader.ts";
import type { BuildWriter } from "./identity-build.ts";
import {
  DELTA_FENCE_LIMIT,
  DELTA_KEY_LIMIT,
  identityDelta,
  identityState,
  joinable,
} from "./identity-log.ts";
import {
  collectIdentityBuilds,
  compactIdentityBuild,
} from "./identity-publisher.ts";

const write = (batch: readonly IngestEvent[]) =>
  send(batch, { replay: true }).pipe(Effect.provide(sinkLayer));
const reset = Effect.gen(function* resetTest() {
  yield* resetPublisher;
  yield* query(
    `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'test', '${yield* hashedKey("phx_test_key")}')`,
  );
});
beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

const VISIBLE =
  "SELECT distinct_id, count(*) AS n FROM events GROUP BY distinct_id ORDER BY distinct_id";
const visible = Effect.map(read(VISIBLE), (data) =>
  data.rows.map((row) => [String(row["distinct_id"]), Number(row["n"])]),
);
const fresh = (item: IngestEvent): IngestEvent => ({
  ...item,
  timestamp: new Date(Date.now() - 1000).toISOString(),
  receivedAt: new Date(Date.now() + 1).toISOString(),
});
const erase = (ids: string) =>
  query(`insert into basin_erasure (project_id, distinct_id, cutoff_received_at)
    select 1, d, now() from (${ids}) v(d)
    on conflict (project_id, distinct_id) do update
      set cutoff_received_at = greatest(basin_erasure.cutoff_received_at, excluded.cutoff_received_at)`);
const FENCED = 2100;
const many = `select 'f' || i from generate_series(1, ${FENCED}) i`;
const pending = Effect.gen(function* pendingFences() {
  const state = yield* identityState(1);
  return (yield* inArchive(
    Effect.suspend(() => identityDelta(1, state?.published ?? 0)),
  ))?.fences.length;
});

const fencedAndPublished = (writer: BuildWriter) =>
  Effect.gen(function* setup() {
    yield* seedMerged(300);
    yield* write([
      event("$pageview", "f1"),
      event("$pageview", "f2"),
      event("$pageview", "f2100"),
      event("$pageview", "keep"),
      event("$pageview", "g1"),
      event("$pageview", "h1"),
    ]);
    yield* clocksMovedOn;
    yield* erase(many);
    expect(
      Number(
        (yield* query<{ total: string }>(
          "select count(*)::text as total from basin_erasure where cutoff_received_at is not null",
        ))[0]?.total,
      ),
    ).toBe(FENCED);
    expect(joinable(yield* identityState(1))).toBe(false);
    expect(yield* statusOf(VISIBLE)).toBe(503);
    yield* publish(writer);
    const state = yield* identityState(1);
    expect(joinable(state)).toBe(true);
    expect(state?.published).toBe(state?.head);
  });

layer(adminLayer, { excludeTestServices: true })(
  "erasure fences published with identity",
  (it) => {
    it.effect(
      "serves a project with more than 2,000 fences from the joined build, with no 503 and nothing inlined",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* fencedAndPublished(writer);
            expect(FENCED).toBeGreaterThan(DELTA_FENCE_LIMIT + 1);
            expect(yield* pending).toBe(0);
            expect(yield* statusOf(VISIBLE)).toBe(200);
            expect(yield* visible).toEqual([
              ["g1", 1],
              ["h1", 1],
              ["keep", 1],
            ]);
            expect(
              yield* statusOf(
                "SELECT person_key, count(*) AS n FROM events GROUP BY person_key",
              ),
            ).toBe(200);
            yield* clocksMovedOn;
            yield* write([fresh(event("$pageview", "f1"))]);
            expect(yield* visible).toEqual([
              ["f1", 1],
              ["g1", 1],
              ["h1", 1],
              ["keep", 1],
            ]);
          }),
        ),
      240_000,
    );

    it.effect(
      "hides an erasure made after the publish at once (inline delta), and after the next publish, a compaction and GC",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* fencedAndPublished(writer);
            yield* erase("values ('g1')");
            expect(yield* pending).toBe(1);
            expect(yield* visible).toEqual([
              ["h1", 1],
              ["keep", 1],
            ]);
            yield* publish(writer);
            expect(yield* pending).toBe(0);
            expect(yield* visible).toEqual([
              ["h1", 1],
              ["keep", 1],
            ]);
            const before = (yield* identityState(1))?.build?.id;
            const compacted = yield* inArchive(
              withLake((lake) =>
                compactIdentityBuild(1, writer, lake, {
                  soft: { rows: 1, bytes: 1e15, files: 1e6 },
                }),
              ),
            );
            expect(compacted.kind).toBe("promoted");
            expect((yield* identityState(1))?.build?.id).not.toBe(before);
            expect(yield* visible).toEqual([
              ["h1", 1],
              ["keep", 1],
            ]);
            yield* collectIdentityBuilds(writer, { graceMs: 0 });
            expect(yield* visible).toEqual([
              ["h1", 1],
              ["keep", 1],
            ]);
            expect(yield* statusOf(VISIBLE)).toBe(200);
          }),
        ),
      240_000,
    );

    it.effect(
      "hides an erasure made while a batch, or a compaction's base, is being written",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* fencedAndPublished(writer);
            yield* erase("values ('f5000')");
            const step = yield* publishOnce(
              writer,
              {},
              { afterWrite: erase("values ('h1')").pipe(Effect.asVoid) },
            );
            expect(step.kind).toBe("published");
            const state = yield* identityState(1);
            expect(state?.published).toBeLessThan(state?.head ?? 0);
            expect(yield* pending).toBe(1);
            expect(yield* visible).toEqual([
              ["g1", 1],
              ["keep", 1],
            ]);
            yield* publish(writer);
            expect(yield* pending).toBe(0);
            expect(yield* visible).toEqual([
              ["g1", 1],
              ["keep", 1],
            ]);
            const compacted = yield* compact(
              writer,
              { soft: { rows: 1, bytes: 1e15, files: 1e6 } },
              { afterWrite: erase("values ('keep')").pipe(Effect.asVoid) },
            );
            expect(["promoted", "waiting", "raced", "lost"]).toContain(
              compacted.kind,
            );
            expect(yield* visible).toEqual([["g1", 1]]);
            yield* publish(writer);
            expect(yield* visible).toEqual([["g1", 1]]);
            expect(yield* pending).toBe(0);
            expect(yield* statusOf(VISIBLE)).toBe(200);
          }),
        ),
      240_000,
    );

    it.effect(
      "more unpublished fences than fit inline fail closed (503) until the next publish",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* fencedAndPublished(writer);
            yield* erase(
              `select 'p' || i from generate_series(1, ${DELTA_KEY_LIMIT + 1}) i`,
            );
            expect(yield* statusOf(VISIBLE)).toBe(503);
            yield* publish(writer);
            expect(yield* statusOf(VISIBLE)).toBe(200);
            expect(yield* visible).toEqual([
              ["g1", 1],
              ["h1", 1],
              ["keep", 1],
            ]);
          }),
        ),
      240_000,
    );
    it.effect(
      "serves 2,100 fences on a project with no merges once published (erasures alone make it joinable)",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* write([
              event("$pageview", "f1"),
              event("$pageview", "f2100"),
              event("$pageview", "keep"),
            ]);
            yield* clocksMovedOn;
            yield* erase(many);
            expect(yield* statusOf(VISIBLE)).toBe(503);
            yield* publish(writer);
            expect(joinable(yield* identityState(1))).toBe(true);
            expect(yield* pending).toBe(0);
            expect(yield* statusOf(VISIBLE)).toBe(200);
            expect(yield* visible).toEqual([["keep", 1]]);
          }),
        ),
      240_000,
    );

    it.effect(
      "serves a multi-reference query on a project with 2,100 fences, with erased events hidden in each reference",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* fencedAndPublished(writer);
            const call = yield* tryInArchive(
              readEvents(
                1,
                "SELECT a.distinct_id FROM events a JOIN events b ON a.uuid = b.uuid ORDER BY a.distinct_id",
              ),
            );
            expect(Result.isSuccess(call) && call.success.rows).toEqual([
              { distinct_id: "g1" },
              { distinct_id: "h1" },
              { distinct_id: "keep" },
            ]);
          }),
        ),
      240_000,
    );

    it.effect(
      "fails closed (503), never stale, when unpublished fences overflow the statement",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* fencedAndPublished(writer);
            const long = `select 'erased-user-' || i || case when i = 7 then '' else repeat('x', 800) end || '@a-rather-long-example-domain.com' from generate_series(1, 1900) i`;
            yield* write([
              event(
                "$pageview",
                "erased-user-7@a-rather-long-example-domain.com",
              ),
            ]);
            yield* clocksMovedOn;
            yield* erase(long);
            expect(yield* pending).toBe(1900);
            expect(yield* statusOf(VISIBLE)).toBe(503);
            expect(
              yield* statusOf(
                "SELECT person_key, count(*) AS n FROM events GROUP BY person_key",
              ),
            ).toBe(503);
            yield* publish(writer);
            expect(yield* statusOf(VISIBLE)).toBe(200);
            expect(yield* visible).toEqual([
              ["g1", 1],
              ["h1", 1],
              ["keep", 1],
            ]);
          }),
        ),
      240_000,
    );

    it.effect(
      "re-erasing a returned alias with a later cutoff hides it at once, after the publish and after a compaction",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* fencedAndPublished(writer);
            yield* clocksMovedOn;
            yield* write([fresh(event("$pageview", "f1"))]);
            expect(yield* visible).toEqual([
              ["f1", 1],
              ["g1", 1],
              ["h1", 1],
              ["keep", 1],
            ]);
            yield* clocksMovedOn;
            yield* erase("values ('f1')");
            expect(yield* pending).toBe(1);
            expect(yield* visible).toEqual([
              ["g1", 1],
              ["h1", 1],
              ["keep", 1],
            ]);
            yield* publish(writer);
            expect(yield* pending).toBe(0);
            expect(yield* visible).toEqual([
              ["g1", 1],
              ["h1", 1],
              ["keep", 1],
            ]);
            const compacted = yield* inArchive(
              withLake((lake) =>
                compactIdentityBuild(1, writer, lake, {
                  soft: { rows: 1, bytes: 1e15, files: 1e6 },
                }),
              ),
            );
            expect(compacted.kind).toBe("promoted");
            expect(yield* visible).toEqual([
              ["g1", 1],
              ["h1", 1],
              ["keep", 1],
            ]);
            yield* clocksMovedOn;
            yield* write([fresh(event("$pageview", "f1"))]);
            expect(yield* visible).toEqual([
              ["f1", 1],
              ["g1", 1],
              ["h1", 1],
              ["keep", 1],
            ]);
          }),
        ),
      240_000,
    );
  },
);
