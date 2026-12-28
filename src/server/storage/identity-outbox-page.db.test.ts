import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { visibleBuildRows } from "../testing/identity-build.ts";
import {
  ANY,
  buildMatchesPg,
  compact,
  hook,
  matchesOracle,
  publish,
  reset,
  setup,
  withCatalog,
} from "../testing/identity-publisher-db.ts";
import { query } from "../testing/persons-fixture.ts";
import { identityState } from "./identity-log.ts";
import { changedRows } from "./identity-publisher-pointer.ts";

beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

const BUILD = "00000000-0000-4000-8000-0000000000aa";

const outbox = (values: string) =>
  query(
    `insert into basin_identity_outbox (project_id, distinct_id, seq) values ${values}`,
  );

const ids = (rows: readonly { distinct_id: string | null }[]) =>
  rows.flatMap((row) => (row.distinct_id === null ? [] : [row.distinct_id]));

layer(adminLayer, { excludeTestServices: true })(
  "identity outbox pages",
  (it) => {
    it.effect("reads a whole same-seq group larger than the batch limit", () =>
      Effect.gen(function* test() {
        yield* outbox("(1, 'x', 5), (1, 'y', 5), (1, 'z', 5)");
        const page = yield* changedRows(1, BUILD, 1, 0, 2);
        expect(ids(page.rows).toSorted()).toEqual(["x", "y", "z"]);
        expect(page.aliases).toBe(3);
        expect(page.covered).toBe(5);
      }),
    );

    it.effect("ends a page before a same-seq group the limit would cut", () =>
      Effect.gen(function* test() {
        yield* outbox("(1, 'a', 1), (1, 'b', 2), (1, 'c', 2)");
        const first = yield* changedRows(1, BUILD, 1, 0, 2);
        expect(ids(first.rows)).toEqual(["a"]);
        expect(first.covered).toBe(1);
        const second = yield* changedRows(1, BUILD, 2, first.covered, 2);
        expect(ids(second.rows).toSorted()).toEqual(["b", "c"]);
        expect(second.covered).toBe(2);
        const done = yield* changedRows(1, BUILD, 3, second.covered, 2);
        expect(ids(done.rows)).toEqual([]);
        expect(done.covered).toBe(2);
      }),
    );

    it.effect("never writes an alias row for the proof id", () =>
      Effect.gen(function* test() {
        yield* outbox("(1, '', 1), (1, 'k', 1)");
        const page = yield* changedRows(1, BUILD, 1, 0);
        expect(ids(page.rows)).toEqual(["k"]);
        expect(page.aliases).toBe(1);
        expect(page.covered).toBe(1);
      }),
    );

    it.effect(
      "compaction catch-up honors batchLimit without splitting a same-seq group",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* setup(writer);
            let writes = 0;
            const afterWrite = yield* hook(
              Effect.gen(function* arrivals() {
                writes += 1;
                if (writes === 1) {
                  yield* query(
                    "insert into basin_erasure (project_id, distinct_id, cutoff_received_at) values (1, 'a4', now())",
                  );
                  yield* query(
                    "insert into basin_erasure (project_id, distinct_id, cutoff_received_at) values (1, 'a5', now()), (1, 'a6', now()), (1, 'a7', now())",
                  );
                }
              }),
            );
            const result = yield* compact(
              writer,
              { soft: ANY, batchLimit: 2 },
              { afterWrite },
            );
            expect(result.kind).toBe("promoted");
            expect(result.kind === "promoted" ? result.build.batch : -1).toBe(
              2,
            );
            const grouped = yield* query<{ groups: number }>(
              "select count(distinct seq)::int as groups from basin_identity_outbox where project_id = 1 and distinct_id in ('a5', 'a6', 'a7')",
            );
            expect(grouped[0]?.groups).toBe(1);
            const state = yield* identityState(1);
            for (const alias of ["a4", "a5", "a6", "a7"]) {
              expect(
                visibleBuildRows.some(
                  (row) =>
                    row.build_id === state?.build?.id &&
                    row.distinct_id === alias &&
                    row.cutoff_received_at !== null,
                ),
                alias,
              ).toBe(true);
            }
            yield* matchesOracle;
            expect((yield* publish(writer))[0]).not.toBe("pending");
            yield* buildMatchesPg;
          }),
        ),
      120_000,
    );
  },
);
