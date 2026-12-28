import { Context, Effect, Option } from "effect";
import type { Tracer } from "effect";

import { LAKE_READ_MS } from "../../query-slots/query-slots.ts";

export const SqlParserWasm = Context.Reference<
  Option.Option<WebAssembly.Module>
>("openhawk/SqlParserWasm", { defaultValue: () => Option.none() });

export const SqlDeadlineMs = Context.Reference<number>(
  "openhawk/SqlDeadlineMs",
  { defaultValue: () => LAKE_READ_MS },
);

export const SqlTracing = Context.Reference<Option.Option<Tracer.Tracer>>(
  "openhawk/SqlTracing",
  { defaultValue: () => Option.none() },
);

export const traced = <Value, Failure, Requirements>(
  run: Effect.Effect<Value, Failure, Requirements>,
) =>
  Effect.gen(function* () {
    const tracer = yield* SqlTracing;
    return yield* Option.isSome(tracer)
      ? Effect.withTracer(run, tracer.value)
      : run;
  });

export const decoded = <Value, Failure, Requirements>(
  decode: () => Effect.Effect<Value, Failure, Requirements>,
) => Effect.withSpan(Effect.suspend(decode), "hawkql.decode");
