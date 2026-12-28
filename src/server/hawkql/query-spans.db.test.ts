import { beforeAll, expect, layer } from "@effect/vitest";
import { Effect, Exit, Layer, Option, Tracer } from "effect";

import {
  adminLayer,
  KEYS,
  SEED_TIMEOUT_MS,
  seedTwoProjects,
} from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { testApp } from "../testing/app.ts";
import { sample, withSqlArchive } from "../testing/sql-archive.ts";

const STAGES = [
  "hawkql.compile",
  "hawkql.scope",
  "hawkql.r2_sql",
  "hawkql.decode",
];

const recording = () => {
  const spans: Tracer.Span[] = [];
  const tracer = Tracer.make({
    span(options) {
      const span = Tracer.nativeTracer.span(options);
      spans.push(span);
      return span;
    },
  });
  return { spans, tracing: tracer };
};

const asked = (query: string) =>
  Effect.gen(function* () {
    const { spans, tracing } = recording();
    const answer = yield* withSqlArchive(
      app.call(
        "/api/projects/1/query/",
        {
          method: "POST",
          headers: { authorization: `Bearer ${KEYS[1]}` },
          body: JSON.stringify({ query: { kind: "HogQLQuery", query } }),
        },
        { database: adminLayer, tracing },
      ),
      [sample(1, 1), sample(1, 2), sample(2, 3)],
    );
    return { status: answer.status, spans };
  });

const named = (spans: readonly Tracer.Span[], name: string) =>
  spans.filter((span) => span.name === name);

beforeAll(
  () => seedTwoProjects.pipe(Effect.provide(adminLayer)),
  SEED_TIMEOUT_MS,
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "HawkQL query spans",
  (it) => {
    it.effect(
      "records one finished span per stage, with the R2 SQL call inside the scope read, in one trace",
      () =>
        Effect.gen(function* () {
          const { status, spans } = yield* asked(
            "select event, count() from events group by event",
          );
          expect(status).toBe(200);
          expect(
            STAGES.map((name) =>
              named(spans, name).map(
                (span) =>
                  "exit" in span.status && Exit.isSuccess(span.status.exit),
              ),
            ),
          ).toEqual(STAGES.map(() => [true]));
          const [scope] = named(spans, "hawkql.scope");
          const [lake] = named(spans, "hawkql.r2_sql");
          expect(
            Option.map(
              lake?.parent ?? Option.none(),
              (parent) => parent.spanId,
            ),
          ).toEqual(Option.some(scope?.spanId));
          expect(
            new Set(
              STAGES.flatMap((name) => named(spans, name)).map(
                (span) => span.traceId,
              ),
            ).size,
          ).toBe(1);
        }),
    );
  },
);
