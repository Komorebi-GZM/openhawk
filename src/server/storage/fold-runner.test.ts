import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Schema } from "effect";
import { Miniflare, Response, convertV4MiniflareOptions } from "miniflare";
import { build } from "vite";

import type {
  FoldAnswer,
  FoldProbe,
  FoldRun,
  FoldRunnerUnderTest,
} from "./fold-runner.contract.ts";
import { foldRunnerContract } from "./fold-runner.contract.ts";
import { FoldResult, FoldUnavailable } from "./fold-runner.ts";
import type { FoldRunner } from "./fold-runner.ts";

const bundleWorker = async () => {
  const built = await build({
    configFile: false,
    logLevel: "silent",
    build: {
      write: false,
      minify: false,
      ssr: new URL(
        "../../stacks/cloudflare/fold-runner.test-support.ts",
        import.meta.url,
      ).pathname,
      rolldownOptions: { external: ["cloudflare:workers"] },
    },
    ssr: { noExternal: true, target: "webworker" },
  });
  const outputs = Array.isArray(built) ? built : [built];
  const chunk = outputs
    .flatMap((output) => ("output" in output ? output.output : []))
    .flatMap((file) => (file.type === "chunk" ? [file] : []))
    .at(0);
  if (chunk === undefined) {
    throw new Error("the fold runner worker did not bundle");
  }
  return chunk.code;
};

let bundled: Promise<string> | undefined;

const bundle = Effect.promise(() => {
  bundled ??= bundleWorker();
  return bundled;
});

const CALLS = ["tick", "wake", "housekeep", "housekeep-write"] as const;

const byOf = (url: string): FoldRun["by"] => {
  const by = CALLS.find((call) => url.endsWith(`/${call}`));
  if (by === undefined) {
    throw new Error(`unknown probe call ${url}`);
  }
  return by;
};

const probe = () => {
  const runs: { by: FoldRun["by"]; start: number; end?: number }[] = [];
  const answers: FoldAnswer[] = [];
  let held: Promise<void> | undefined;
  let active = 0;
  let busiest = 0;
  const fold = async ({ url }: { readonly url: string }) => {
    const run: (typeof runs)[number] = {
      by: byOf(url),
      start: Date.now(),
    };
    runs.push(run);
    active += 1;
    busiest = Math.max(busiest, active);
    const answer = answers.shift() ?? FoldResult.Folded({});
    try {
      await held;
      if (answer === "crash") {
        return new Response("crashed", { status: 500 });
      }
      return Response.json(answer);
    } finally {
      active -= 1;
      run.end = Date.now();
    }
  };
  return {
    fold,
    probe: {
      answer: (next: readonly FoldAnswer[]) =>
        Effect.sync(() => {
          answers.push(...next);
        }),
      hold: Effect.sync(() => {
        const gate = Promise.withResolvers<void>();
        held = gate.promise;
        return Effect.sync(() => {
          held = undefined;
          gate.resolve();
        });
      }),
      runs: Effect.sync((): readonly FoldRun[] =>
        runs.map(({ by, start, end }) => ({ by, start, end })),
      ),
      busiest: Effect.sync(() => busiest),
    },
  };
};

const Answered = Schema.Union([
  Schema.Struct({ unavailable: Schema.String }),
  Schema.Struct({
    value: Schema.NullOr(
      Schema.Union([
        Schema.TaggedStruct("Folded", {}),
        Schema.TaggedStruct("Overlapped", {}),
        Schema.TaggedStruct("Failed", { error: Schema.String }),
      ]),
    ),
  }),
]);

const through = (miniflare: Miniflare, worker: string, path: string) =>
  Effect.flatMap(
    Effect.promise(async () =>
      (
        await (await miniflare.getWorker(worker)).fetch(`http://fold${path}`)
      ).json(),
    ),
    (body) => {
      const answered = Schema.decodeUnknownSync(Answered)(body);
      return "unavailable" in answered
        ? Effect.fail(new FoldUnavailable({ message: answered.unavailable }))
        : Effect.succeed(answered.value);
    },
  );

const runnerAt = (
  miniflare: Miniflare,
  worker: string,
  binding: string,
): FoldRunner["Service"] => ({
  tick: Effect.flatMap(
    through(miniflare, worker, `/${binding}/tick`),
    (value) =>
      value === null
        ? Effect.die("a tick answered nothing")
        : Effect.succeed(value),
  ),
  wake: Effect.asVoid(through(miniflare, worker, `/${binding}/wake`)),
});

const started = Effect.fn("started")(function* (
  className: "ProbeFold" | "AlarmProbeFold",
) {
  const script = yield* bundle;
  const { fold, probe: control } = probe();
  const miniflare = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new Miniflare(
          convertV4MiniflareOptions({
            workers: [
              {
                name: "first",
                modules: [
                  { type: "ESModule", path: "worker.mjs", contents: script },
                ],
                compatibilityDate: "2026-06-01",
                compatibilityFlags: ["nodejs_compat"],
                durableObjects: { FOLD: className },
                serviceBindings: { PROBE: fold },
              },
              {
                name: "second",
                modules: [
                  { type: "ESModule", path: "worker.mjs", contents: script },
                ],
                compatibilityDate: "2026-06-01",
                compatibilityFlags: ["nodejs_compat"],
                durableObjects: {
                  FOLD: { className, scriptName: "first" },
                },
                serviceBindings: { PROBE: fold },
              },
            ],
          }),
        ),
    ),
    (running) => Effect.promise(() => running.dispose()),
  );
  const missing = runnerAt(miniflare, "first", "missing");
  yield* Effect.ignore(missing.wake);
  yield* Effect.ignore(runnerAt(miniflare, "second", "missing").wake);
  return {
    housekeep: through(miniflare, "first", "/bound/housekeep"),
    otherHousekeep: through(miniflare, "second", "/bound/housekeep"),
    runner: runnerAt(miniflare, "first", "bound"),
    other: runnerAt(miniflare, "second", "bound"),
    missing,
    probe: control,
  };
});

const paced: FoldRunnerUnderTest = { open: started("ProbeFold") };
const alarmed: FoldRunnerUnderTest = { open: started("AlarmProbeFold") };

describe.each([
  ["a Durable Object in workerd", paced],
  ["a Durable Object that wakes by alarm", alarmed],
])("FoldRunner on %s", (_name, under) => {
  foldRunnerContract(under);
});

const seen = (control: FoldProbe, count: number) =>
  Effect.gen(function* () {
    while ((yield* control.runs).length < count) {
      yield* Effect.sleep(20);
    }
  }).pipe(Effect.timeout("10 seconds"));

describe("housekeeping in its own Durable Object", () => {
  it.live(
    "does one run's work when two Workers call at once",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const {
            housekeep,
            otherHousekeep,
            probe: control,
          } = yield* started("ProbeFold");
          const release = yield* control.hold;
          const first = yield* Effect.forkChild(housekeep);
          yield* seen(control, 1);
          yield* otherHousekeep;
          yield* release;
          yield* Fiber.join(first);
          expect((yield* control.runs).map(({ by }) => by)).toEqual([
            "housekeep",
            "housekeep-write",
          ]);
          yield* otherHousekeep;
          expect(yield* control.runs).toHaveLength(4);
        }),
      ),
    60_000,
  );

  it.live(
    "runs again after a run crashes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { housekeep, probe: control } = yield* started("ProbeFold");
          yield* control.answer(["crash"]);
          expect((yield* Effect.flip(housekeep)).message).toMatch(
            /^Housekeeping failed: /u,
          );
          yield* housekeep;
          expect((yield* control.runs).map(({ by }) => by)).toEqual([
            "housekeep",
            "housekeep",
            "housekeep-write",
          ]);
        }),
      ),
    60_000,
  );

  it.live(
    "runs while a fold is stuck",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const {
            housekeep,
            runner,
            probe: control,
          } = yield* started("ProbeFold");
          const release = yield* control.hold;
          const stuck = yield* Effect.forkChild(runner.tick);
          yield* seen(control, 1);
          const running = yield* Effect.forkChild(housekeep);
          yield* seen(control, 2);
          expect((yield* control.runs).map(({ by }) => by)).toEqual([
            "tick",
            "housekeep",
          ]);
          yield* release;
          yield* Fiber.join(running);
          yield* Fiber.join(stuck);
        }),
      ),
    60_000,
  );
});

describe("the Durable Object fold runner", () => {
  it.live(
    "names the missing binding, and folds nothing without it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { missing, probe: control } = yield* started("ProbeFold");
          const failures = [
            yield* Effect.flip(missing.tick),
            yield* Effect.flip(missing.wake),
          ];
          expect(failures.map(({ message }) => message)).toEqual([
            "The BASIN_FOLD Durable Object binding is missing: the fold runs only there",
            "The BASIN_FOLD Durable Object binding is missing: the fold runs only there",
          ]);
          expect(yield* control.runs).toEqual([]);
        }),
      ),
    60_000,
  );

  it.live(
    "says that the call to the object failed when the fold crashes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { runner, probe: control } = yield* started("ProbeFold");
          yield* control.answer(["crash"]);
          expect((yield* Effect.flip(runner.tick)).message).toMatch(
            /^BasinFold call failed: .*fold crashed/u,
          );
        }),
      ),
    60_000,
  );
});
