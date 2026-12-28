import { expect } from "@effect/vitest";
import { Clock, Deferred, Effect, Fiber } from "effect";

import type { Fold } from "../fold/fold.ts";
import type {
  BuildWriter,
  IdentityBuildRow,
} from "../server/storage/identity-build.ts";
import { collectIdentityBuilds } from "../server/storage/identity-publisher.ts";
import { onEachDatabase, portableSql } from "../server/testing/databases.ts";
import { event } from "../server/testing/fold-pages.ts";
import { visibleBuildRows } from "../server/testing/identity-build.ts";
import {
  capture,
  compact,
  eraseEvents,
  publish,
  published,
  recover,
  visits,
  withWriter,
} from "../server/testing/identity-lake.ts";
import { IdentityLog } from "./identity-log.ts";

const build = Effect.flatMap(IdentityLog, (log) =>
  Effect.map(log.state(1), (state) => state?.build?.id),
);

const LATE_WRITES = [
  { write: "update", run: publish, batch: "later" },
  { write: "base", run: compact, batch: "first" },
  { write: "catch-up", run: compact, batch: "later" },
] as const;

const landingLate = (
  writer: BuildWriter,
  batch: "first" | "later",
  beforeCatchup: Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<readonly IdentityBuildRow[]>();
    const slow: BuildWriter = {
      ...writer,
      append: (rows) => {
        const first = rows.some((row) => row.batch === 0);
        return first === (batch === "first")
          ? Effect.andThen(Deferred.succeed(started, rows), Effect.never)
          : Effect.andThen(writer.append(rows), beforeCatchup);
      },
    };
    const land = yield* Effect.cached(
      Effect.flatMap(Deferred.await(started), writer.append),
    );
    return { slow, started: Deferred.await(started), land };
  });

onEachDatabase("a stopped identity run", (it) => {
  it.effect.each(LATE_WRITES)(
    "answers the same when a stopped run's $write lands late",
    ({ write, run, batch }) =>
      withWriter((writer) =>
        Effect.gen(function* () {
          yield* published(writer);
          const context = yield* Effect.context<Fold>();
          let index = 60;
          for (const lands of ["before", "during", "after"] as const) {
            index += 1;
            const page = index * 100;
            const [erased, kept, merged] = [
              `old${index}`,
              `a${index + 20}`,
              `new${index}`,
            ];
            yield* capture([
              event(page, "visit", erased),
              event(page + 1, "visit", kept),
              event(page + 2, "visit", merged),
            ]);
            yield* eraseEvents(`a${index + 100}`);
            if (run === compact) {
              yield* publish(writer);
            }
            const change = capture([
              event(page + 3, "$identify", `u${index + 40}`, {
                $anon_distinct_id: erased,
              }),
            ]).pipe(
              Effect.provideContext(context),
              Effect.orDie,
              Effect.asVoid,
            );
            if (write !== "catch-up") {
              yield* change;
            }
            const { slow, started, land } = yield* landingLate(
              writer,
              batch,
              write === "catch-up" ? change : Effect.void,
            );
            const stopped = yield* Effect.forkChild(run(slow));
            const late = yield* started;
            yield* Fiber.interrupt(stopped);
            const stale = late.find((row) => row.distinct_id === erased);
            expect(stale?.person_key, lands).toBe(`d:u${index + 40}`);

            yield* eraseEvents(erased);
            yield* capture([
              event(page + 4, "$identify", "u2", { $anon_distinct_id: merged }),
            ]);
            const answers = Effect.map(visits, (rows) =>
              rows.filter((row) =>
                [erased, kept, merged].some((id) => row.startsWith(`${id}=`)),
              ),
            );
            const expected = [`${kept}=d:u${index + 20}`, `${merged}=d:u2`];
            expect(yield* answers, lands).toEqual(expected);
            if (lands === "before") {
              yield* land;
              expect(yield* answers, lands).toEqual(expected);
            }
            const next: BuildWriter =
              lands === "during"
                ? {
                    ...writer,
                    append: (rows) => Effect.andThen(land, writer.append(rows)),
                  }
                : writer;
            const kinds: string[] = [];
            while (!kinds.includes("promoted") && kinds.length < 4) {
              kinds.push(yield* compact(next));
            }
            expect(kinds, lands).toContain("promoted");
            expect(kinds, lands).not.toContain("busy");
            yield* land;
            expect(yield* answers, lands).toEqual(expected);
            yield* recover(writer);
            expect(yield* answers, lands).toEqual(expected);

            const buildId = late[0]?.build_id;
            const left = () =>
              visibleBuildRows.filter((row) => row.build_id === buildId);
            expect(left().length, lands).toBeGreaterThan(0);
            expect(yield* build, lands).not.toBe(buildId);
            yield* collectIdentityBuilds(writer, { graceMs: 0 });
            expect(left(), lands).toEqual([]);
            expect(yield* answers, lands).toEqual(expected);
          }
        }),
      ),
    120_000,
  );

  it.effect(
    "has 20 minutes for its last write before its files are removed",
    () =>
      withWriter((writer) =>
        Effect.gen(function* () {
          yield* published(writer);
          yield* compact(writer);
          const collectedAfter = (minutes: number) =>
            Effect.gen(function* () {
              const at = new Date(
                (yield* Clock.currentTimeMillis) - minutes * 60_000,
              );
              yield* portableSql(
                `update basin_identity_builds set retired_at = '${at.toISOString()}' where state = 'retired'`,
              );
              return (yield* collectIdentityBuilds(writer)).builds.length;
            });
          expect(yield* collectedAfter(19)).toBe(0);
          expect(yield* collectedAfter(21)).toBe(1);
        }),
      ),
  );
});
