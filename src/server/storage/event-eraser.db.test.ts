import { expect } from "@effect/vitest";
import { Deferred, Effect, Fiber, Result } from "effect";
import { TestClock } from "effect/testing";
import { vi } from "vitest";

import { LakeTableError } from "../../cloud/lake/iceberg.ts";
import type * as Database from "../../db/database.ts";
import { adjustWhenSleeping } from "../testing/clock.ts";
import { onEachDatabase, TestDatabase } from "../testing/databases.ts";
import {
  deletePerson,
  event,
  mixedDay,
  progress,
  settled,
  statusOf,
  uuidsOf,
} from "../testing/erase-lake.ts";
import { eventLake } from "../testing/event-lake.ts";
import { capturedLogs } from "../testing/logs.ts";
import { updatedByNewerVersion } from "../testing/newer-version.ts";
import { eraseWithDatabase } from "./event-eraser.ts";
import { EventFiles } from "./event-files.ts";
import type { EventLake } from "./event-files.ts";

const tested = vi.hoisted((): { layer?: Database.DatabaseLayer } => ({}));
vi.mock("../../db/database.ts", async (original) => ({
  ...(await original<typeof Database>()),
  databaseLayer: () => Result.fromNullishOr(tested.layer, () => "no database"),
}));

const lost = Effect.fail(new LakeTableError({ message: "lost" }));

const uploading = (
  lake: EventLake,
  parts: Partial<Effect.Success<ReturnType<EventLake["upload"]>>>,
): EventLake => ({
  ...lake,
  upload: (path) =>
    Effect.map(lake.upload(path), (upload) => ({ ...upload, ...parts })),
});

const erase = (lake: EventLake) =>
  eraseWithDatabase({}).pipe(
    Effect.provideService(EventFiles, { open: Effect.succeed(lake) }),
  );

const filesRead = Effect.map(progress, ({ files }) =>
  files.filter(({ state }) => String(state).includes('"Read"')),
);

const outOfTime = (hanging: (unanswered: Effect.Effect<never>) => EventLake) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<true>();
    const unanswered = Effect.andThen(
      Deferred.succeed(reached, true),
      Effect.never,
    );
    const erasing = yield* Effect.forkChild(erase(hanging(unanswered)));
    yield* Deferred.await(reached);
    yield* adjustWhenSleeping("14 minutes");
    return yield* Fiber.join(erasing);
  }).pipe(Effect.provide(TestClock.layer()));

onEachDatabase("a step that erases events", (it) => {
  it.effect.each([
    [
      "the storage",
      (unanswered: Effect.Effect<never>) => ({ part: () => unanswered }),
    ],
    [
      "the end of a failed upload",
      (unanswered: Effect.Effect<never>) => ({
        part: () => lost,
        abort: unanswered,
      }),
    ],
  ] as const)(
    "ends after fourteen minutes when %s never answers, and the next one goes on",
    ([, hanging]) =>
      Effect.gen(function* () {
        tested.layer = (yield* TestDatabase).layer;
        const day = eventLake();
        const { kept, rows } = mixedDay();
        yield* day.append(rows);
        yield* deletePerson();
        expect(yield* erase(day.lake)).toBe("more");
        expect(yield* erase(day.lake)).toBe("more");
        const { lines, capture } = capturedLogs();
        const reply = yield* capture(
          outOfTime((unanswered) => uploading(day.lake, hanging(unanswered))),
        );
        expect(reply).toBe("failed");
        expect(lines).toEqual([
          expect.stringContaining("the run was stopped after 14m"),
        ]);
        expect(yield* settled(day)).toBe("waiting");
        expect(yield* day.uuids).toEqual(uuidsOf(kept));
      }),
  );

  it.effect("waits after a newer version's update, and then goes on", () =>
    Effect.gen(function* () {
      tested.layer = (yield* TestDatabase).layer;
      const day = eventLake();
      const { kept, rows } = mixedDay();
      yield* day.append(rows);
      yield* deletePerson();
      expect(yield* erase(day.lake)).toBe("more");
      const before = yield* progress;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* updatedByNewerVersion;
          expect(yield* erase(day.lake)).toBe("idle");
          expect(yield* progress).toEqual(before);
          expect(yield* statusOf()).toEqual([false]);
          expect(yield* day.uuids).toEqual(uuidsOf(rows));
        }),
      );
      expect(yield* settled(day)).toBe("waiting");
      expect(yield* day.uuids).toEqual(uuidsOf(kept));
    }),
  );

  it.effect("keeps the files it has read when it runs out of time", () =>
    Effect.gen(function* () {
      tested.layer = (yield* TestDatabase).layer;
      const day = eventLake();
      for (const name of ["one", "two", "three"]) {
        yield* day.append([event(name)]);
      }
      yield* deletePerson();
      for (const read of [1, 2]) {
        const opened = new Set<string>();
        const reply = yield* outOfTime((unanswered) => ({
          ...day.lake,
          read: (path, offset, length) => {
            opened.add(path);
            return opened.size > 1
              ? unanswered
              : day.lake.read(path, offset, length);
          },
        }));
        expect(reply).toBe("failed");
        expect(yield* filesRead).toHaveLength(read);
      }
      expect(yield* erase(day.lake)).toBe("more");
      expect(yield* filesRead).toHaveLength(3);
    }),
  );
});
