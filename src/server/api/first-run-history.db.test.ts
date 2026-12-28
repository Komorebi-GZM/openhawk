import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { OTHER_PROJECT_KEY, query } from "../testing/dashboards.ts";
import { ingestedEvent, resetFirstRun } from "../testing/first-run.ts";

beforeEach(resetFirstRun);

const routeLayer = Layer.merge(adminLayer, testApp);

layer(routeLayer, { excludeTestServices: true })(
  "first-run history from Basin projections",
  (it) => {
    it.effect("does not turn a dedup claim into a real arrival", () =>
      Effect.gen(function* test() {
        yield* query(`insert into basin_receipts(project_id,uuid,event,utc_day,received_at,slot)
          values (1,gen_random_uuid(),'$pageview',0,now(),0)`);
        expect(yield* ingestedEvent()).toBe(false);
        expect(
          yield* query("select project_id from project_arrivals"),
        ).toHaveLength(0);
      }),
    );
    it.effect(
      "waits for the fold and scopes its event marker to the project",
      () =>
        Effect.gen(function* test() {
          expect(yield* ingestedEvent()).toBe(false);
          yield* query(`insert into project_arrivals(project_id,events_first_at)
          values (1,'2026-12-07T10:00:00Z')`);
          expect(yield* ingestedEvent()).toBe(true);
          expect(yield* ingestedEvent(2, OTHER_PROJECT_KEY)).toBe(false);
        }),
    );
  },
);
