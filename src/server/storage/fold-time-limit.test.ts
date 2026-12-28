import { expect, it } from "@effect/vitest";
import { Clock, DateTime, Duration, Effect, Fiber, Layer } from "effect";

import { EventErasure } from "../../event-erasure/event-erasure.ts";
import { Fold, FoldFailed, FoldStatus } from "../../fold/fold.ts";
import { adjustWhenSleeping } from "../testing/clock.ts";
import { memoryAttempts } from "../testing/fold-attempts.ts";
import { eventColumns, foldLake, parquetFile } from "../testing/fold-lake.ts";
import { consumeBasin } from "./basin-consumer.ts";
import { EventTables } from "./event-tables.ts";
import { FoldAttempts, storedAttempts } from "./fold-attempts.ts";

const unanswered = () => Promise.withResolvers<never>().promise;

const lake = Effect.promise(() =>
  foldLake([[parquetFile(10, eventColumns(0))]]),
);

const reader = (_path: string, byteLength = 0) => ({
  byteLength,
  slice: unanswered,
});

const idle = FoldStatus.of({
  positions: Effect.succeed({ cursor: null, lanes: [], deleted: [] }),
  dropDeletedLanes: Effect.void,
  failuresAt: () => Effect.succeed(0),
  block: () => Effect.succeed(null),
  unblock: Effect.succeed(null),
  quarantined: Effect.succeed(null),
});

interface Parts {
  readonly events?: Partial<Effect.Success<EventTables["Service"]["events"]>>;
  readonly status?: Partial<FoldStatus["Service"]>;
  readonly attempts?: FoldAttempts["Service"];
  readonly applyPage?: Fold["Service"]["applyPage"];
  readonly erasure?: Partial<EventErasure["Service"]>;
}

const run = ({
  events,
  status,
  attempts = memoryAttempts(),
  applyPage = () => Effect.die("no page is read"),
  erasure,
}: Parts) =>
  Effect.gen(function* () {
    const { metadata, table } = yield* lake;
    return yield* consumeBasin().pipe(
      Effect.flip,
      Effect.provideService(FoldAttempts, attempts),
      Effect.provide(
        Layer.mock(EventErasure, { covered: Effect.succeedNone, ...erasure }),
      ),
      Effect.provideService(Fold, {
        applyPage,
        apply: () => Effect.die("no command is sent"),
      }),
      Effect.provideService(FoldStatus, { ...idle, ...status }),
      Effect.provideService(EventTables, {
        events: Effect.succeed({
          ...table,
          load: Effect.succeed(metadata),
          ...events,
        }),
        identityBuilds: Effect.die("the fold builds no identities"),
      }),
      Effect.forkChild,
    );
  });

const OUT_OF_TIME = { message: "stopped after 2m" };

it.effect.each([
  ["the catalog", { load: Effect.promise(unanswered) }],
  ["a file", { resolver: { reader } }],
] as const)(
  "a fold ends after two minutes when %s never answers",
  ([, events]) =>
    Effect.gen(function* test() {
      const errors: string[] = [];
      const folding = yield* run({
        events,
        status: {
          block: (error) =>
            Effect.sync(() => {
              errors.push(error);
              return null;
            }),
        },
      });
      yield* adjustWhenSleeping("2 minutes");
      expect(yield* Fiber.join(folding)).toMatchObject(OUT_OF_TIME);
      expect(errors).toEqual([expect.stringContaining("stopped after 2m")]);
    }),
);

it.effect(
  "a fold ends after three minutes when its status is never saved either",
  () =>
    Effect.gen(function* test() {
      const start = yield* Clock.currentTimeMillis;
      const folding = yield* run({
        status: { positions: Effect.never, block: () => Effect.never },
      });
      yield* adjustWhenSleeping("2 minutes");
      yield* adjustWhenSleeping("1 minute");
      expect(yield* Fiber.join(folding)).toMatchObject(OUT_OF_TIME);
      expect((yield* Clock.currentTimeMillis) - start).toBe(
        Duration.toMillis("3 minutes"),
      );
    }),
);

it.effect(
  "a fold ends after two minutes when a failed attempt is never saved",
  () =>
    Effect.gen(function* test() {
      let saves = 0;
      const folding = yield* run({
        attempts: storedAttempts({
          get: () => Promise.resolve(),
          put: () => {
            saves += 1;
            return saves === 1 ? Promise.resolve() : unanswered();
          },
          delete: () => Promise.resolve(),
          sync: () => Promise.resolve(),
        }),
        applyPage: () =>
          Effect.fail(new FoldFailed({ state: "08006", message: "lost" })),
      });
      yield* adjustWhenSleeping("2 minutes");
      expect(yield* Fiber.join(folding)).toMatchObject(OUT_OF_TIME);
      expect(saves).toBe(2);
    }),
);

it.effect("a page counts as stopped when reopening its deletions hangs", () =>
  Effect.gen(function* test() {
    const attempts = memoryAttempts();
    const folding = yield* run({
      attempts,
      erasure: {
        covered: Effect.succeedSome({
          through: DateTime.makeUnsafe("2027-01-01T00:00:00Z"),
        }),
        reopen: () => Effect.never,
      },
    });
    yield* adjustWhenSleeping("2 minutes");
    expect(yield* Fiber.join(folding)).toMatchObject(OUT_OF_TIME);
    expect(yield* attempts.last).toMatchObject({ stops: 0, running: true });
  }),
);
