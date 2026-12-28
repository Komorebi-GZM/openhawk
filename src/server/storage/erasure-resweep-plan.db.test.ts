import { PgClient } from "@effect/sql-pg";
import { expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import {
  ERASURE_LANDING_MS,
  REPLAY_R2_CALLS,
  WORKER_SUBREQUESTS,
  sessionR2Calls,
} from "./replay-erasures.ts";
import { MAX_DELETED_OBJECTS } from "./replay-store.ts";
import { RETENTION_LIMITS } from "./retention.ts";

layer(adminLayer, { excludeTestServices: true })(
  "erasure re-sweep plan",
  (it) => {
    it.effect("derives the landing horizon and the R2 cap", () =>
      Effect.sync(() => {
        const tokenCacheMs = 30_000;
        const replayStageMs = 15_000;
        const abandonedPutMs = 30_000;
        const clockSkewMs = 60_000;
        expect(ERASURE_LANDING_MS).toBe(
          tokenCacheMs + replayStageMs + abandonedPutMs + clockSkewMs,
        );
        expect(WORKER_SUBREQUESTS).toBe(10_000);
        expect(REPLAY_R2_CALLS).toBeGreaterThanOrEqual(
          sessionR2Calls(MAX_DELETED_OBJECTS),
        );
        expect(RETENTION_LIMITS.resweepLandingMs).toBe(ERASURE_LANDING_MS);
      }),
    );

    it.effect(
      "the unswept query is an index range scan on replay_erasures_resweep_idx",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          const plan = yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`set local enable_seqscan = off`;
              yield* sql`set local enable_bitmapscan = off`;
              return yield* sql.unsafe<{ "QUERY PLAN": string }>(
                `explain select project_id, session_id, erased_at from replay_erasures
             where erased_at is not null and resweep_done_at is null
               and erased_at <= now() - make_interval(secs => ${ERASURE_LANDING_MS / 1000})
             order by erased_at, project_id, session_id limit 100`,
              );
            }),
          );
          const text = plan.map((row) => row["QUERY PLAN"]).join("\n");
          expect(text).toMatch(
            /Index (?:Only )?Scan using replay_erasures_resweep_idx/u,
          );
          expect(text).not.toMatch(/Sort/u);
        }),
    );
  },
);
