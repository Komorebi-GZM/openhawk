import { Effect, Schema } from "effect";

import type {
  FoldResult,
  FoldRunner,
  FoldUnavailable,
} from "../../server/storage/fold-runner.ts";
import { alarmFoldObject } from "../../server/testing/alarm-fold-object.ts";
import { foldObject } from "./fold-object.ts";
import { durableObjectFoldRunner } from "./fold-runner.ts";
import { housekeepingThroughObject } from "./housekeeping-runner.ts";

interface ProbeBindings {
  readonly PROBE: { fetch: (url: string) => Promise<Response> };
  readonly FOLD: Parameters<typeof durableObjectFoldRunner<unknown>>[0] &
    Parameters<typeof housekeepingThroughObject<unknown>>[0];
}

const Answer = Schema.Union([
  Schema.TaggedStruct("Folded", {}),
  Schema.TaggedStruct("Failed", { error: Schema.String }),
]);

const fold = async (env: ProbeBindings, by: string): Promise<FoldResult> => {
  const response = await env.PROBE.fetch(`http://probe/${by}`);
  if (!response.ok) {
    throw new Error(`fold crashed: ${await response.text()}`);
  }
  return Schema.decodeUnknownSync(Answer)(await response.json());
};

const folds = {
  onTick: (env: ProbeBindings) => fold(env, "tick"),
  onWake: (env: ProbeBindings) => fold(env, "wake"),
};

export const ProbeFold = foldObject<ProbeBindings>({
  ...folds,
  onApply: () => Promise.reject(new Error("The probe takes no commands")),
  onHousekeep: (env, _at, stillRunning) =>
    Effect.gen(function* () {
      yield* Effect.tryPromise(() => fold(env, "housekeep"));
      yield* stillRunning;
      yield* Effect.tryPromise(() => fold(env, "housekeep-write"));
    }),
  onErase: () => Promise.reject(new Error("The probe erases nothing")),
});
export const AlarmProbeFold = alarmFoldObject(folds);

const run = (runner: FoldRunner["Service"], call: string) => {
  const answered: Effect.Effect<FoldResult | null, FoldUnavailable> =
    call === "tick" ? runner.tick : Effect.as(runner.wake, null);
  return answered.pipe(
    Effect.map((value) => Response.json({ value })),
    Effect.catchTag("FoldUnavailable", ({ message }) =>
      Effect.succeed(Response.json({ unavailable: message })),
    ),
  );
};

const worker = {
  fetch: (request: Request, env: ProbeBindings) => {
    const [binding, call] = new URL(request.url).pathname
      .split("/")
      .filter((part) => part !== "");
    if (call === "housekeep") {
      return Effect.runPromise(
        Effect.match(housekeepingThroughObject(env.FOLD, new Date(0)), {
          onFailure: ({ message }) => Response.json({ unavailable: message }),
          onSuccess: () => Response.json({ value: null }),
        }),
      );
    }
    return Effect.runPromise(
      run(
        durableObjectFoldRunner(binding === "missing" ? undefined : env.FOLD),
        call ?? "",
      ),
    );
  },
};

export default worker;
