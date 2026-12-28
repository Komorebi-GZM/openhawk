import { Effect, Logger } from "effect";

export const capturedLogs = () => {
  const lines: string[] = [];
  const logger = Logger.make((options) => {
    lines.push(JSON.stringify(Logger.formatStructured.log(options)));
  });
  return {
    lines,
    capture: <Value, Failure, Requirements>(
      effect: Effect.Effect<Value, Failure, Requirements>,
    ) => Effect.provide(effect, Logger.layer([logger])),
  };
};

export const quietly = <Value, Failure, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>,
) => Effect.provide(effect, Logger.layer([]));

export const logged = <Value, Failure, Requirements>(
  body: (
    lines: readonly string[],
  ) => Effect.Effect<Value, Failure, Requirements>,
) => {
  const logs = capturedLogs();
  return logs.capture(body(logs.lines));
};
