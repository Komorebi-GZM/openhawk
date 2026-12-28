import { expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import * as app from "../testing/app.ts";
import { MeasuredD1, seedCrowd, slowed } from "../testing/d1-reads.ts";
import { call } from "../testing/databases.ts";
import { addKey } from "../testing/keys.ts";
import { addProject } from "../testing/projects.ts";

const KEY = "phx_many_people_key";
const PEOPLE = 20_000;

const listed = (query: string) =>
  Effect.map(
    call(
      `/api/projects/1/persons/?${query}`,
      { headers: { authorization: `Bearer ${KEY}` } },
      {},
    ),
    ({ status, body }) => ({ status, body }),
  );

layer(Layer.merge(MeasuredD1, app.testApp), {
  excludeTestServices: true,
  timeout: 60_000,
})("searching more people than there is time for on D1", (it) => {
  it.effect("says so, and leaves room for the next search", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* addKey(KEY);
      yield* seedCrowd(PEOPLE);
      for (const query of ["search=nobody", "email=nobody@shop.test"]) {
        for (let time = 0; time < 3; time += 1) {
          expect(yield* slowed(listed(query), 1000)).toMatchObject({
            status: 504,
            body: {
              code: "query_timeout",
            },
          });
        }
        expect(yield* listed(query)).toMatchObject({
          status: 200,
          body: { results: [] },
        });
      }
      expect(yield* slowed(listed("distinct_id=bulk-7"), 1000)).toMatchObject({
        status: 200,
        body: { results: [{ distinct_ids: ["bulk-7"] }] },
      });
    }),
  );
});
