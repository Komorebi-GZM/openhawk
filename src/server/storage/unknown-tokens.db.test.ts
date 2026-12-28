import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { TestConsole } from "effect/testing";

import { testApp } from "../testing/app.ts";
import { query } from "../testing/dashboards.ts";
import {
  at,
  capture,
  event,
  ingested,
  resetFirstRun,
  services,
  write,
} from "../testing/first-run.ts";

beforeEach(resetFirstRun);

const UNKNOWN = "phc_unknown_to_this_install";

const warnings = <Value, Failure, Requires>(
  run: Effect.Effect<Value, Failure, Requires>,
) =>
  Effect.andThen(run, TestConsole.warnLines).pipe(
    Effect.provide(TestConsole.layer),
  );

layer(Layer.merge(services, testApp), { excludeTestServices: true })(
  "unknown project tokens at capture",
  (it) => {
    it.effect("log a prefix from /e/ once a minute and store nothing", () =>
      Effect.gen(function* test() {
        const calls = yield* warnings(
          Effect.gen(function* send() {
            const answer = yield* capture("/e/", [
              event(UNKNOWN, "$pageview"),
              event(UNKNOWN, "signup"),
            ]);
            expect(answer.status).toBe(200);
            const again = yield* capture("/e/", event(UNKNOWN, "later"));
            expect(again.status).toBe(200);
            const known = yield* capture("/e/", event("phc_one", "$pageview"));
            expect(known.status).toBe(200);
          }),
        );
        expect(calls).toEqual([
          { event: "unknown_token", prefix: "phc_unkn", count: 2 },
        ]);
        expect(JSON.stringify(calls)).not.toContain(UNKNOWN);
        const stored = yield* query<{ event: string }>(
          "select event from basin_receipts order by event",
        );
        expect(stored).toEqual([{ event: "$pageview" }]);
      }),
    );

    it.effect("stay quiet when every token is known", () =>
      Effect.gen(function* test() {
        const calls = yield* warnings(
          write([
            ingested("phc_one", "$pageview", at("2026-12-07T12:00:00.000Z")),
            ingested("phc_two", "$pageview", at("2026-12-07T12:00:00.000Z")),
          ]),
        );
        expect(calls).toEqual([]);
      }),
    );
  },
);
