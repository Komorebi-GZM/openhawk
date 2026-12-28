import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { onEachDatabase } from "../testing/databases.ts";
import {
  deletePerson,
  event,
  mixedDay,
  settled,
  statusOf,
  sweep,
  uuidsOf,
} from "../testing/erase-lake.ts";
import { eventLake } from "../testing/event-lake.ts";
import { CommitConflict } from "./event-files.ts";

onEachDatabase("erasing around Cloudflare's merges", (it) => {
  it.effect("lets a merge that is due start and finish before it swaps", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { kept, rows } = mixedDay();
      const more = [event("another")];
      yield* lake.append(rows);
      yield* lake.append(more);
      yield* deletePerson();
      let asked = 0;
      let merged = false;
      let finishMerge: Effect.Effect<void, CommitConflict> = Effect.void;
      lake.answerMerging(
        Effect.gen(function* () {
          asked += 1;
          if (asked === 2) {
            finishMerge = yield* lake.startMerge;
          }
          if (asked === 4) {
            yield* Effect.orDie(finishMerge);
            merged = true;
          }
          const away = asked === 1 ? 60_000 : 120_000_000;
          return {
            on: true,
            nextAt: Date.now() + (asked < 4 ? away : 3_600_000),
            running: asked === 2 || asked === 3 ? true : undefined,
          };
        }),
      );
      expect(yield* settled(lake)).toBe("waiting");
      expect(merged).toBe(true);
      expect(yield* lake.uuids).toEqual(uuidsOf([...kept, ...more]));
      yield* lake.expire;
      yield* sweep(lake);
      expect(yield* settled(lake)).toBe("idle");
      expect(yield* statusOf()).toEqual([true]);
    }),
  );

  it.effect("leaves the swap to a later run when a merge takes too long", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { kept, rows } = mixedDay();
      yield* lake.append(rows);
      yield* deletePerson();
      let asked = 0;
      let running: true | undefined = true;
      lake.answerMerging(
        Effect.sync(() => {
          asked += 1;
          return { on: true, nextAt: Date.now() + 120_000_000, running };
        }),
      );
      expect(yield* settled(lake)).toBe("waiting");
      expect(asked).toBe(6);
      expect(yield* lake.uuids).toEqual(uuidsOf(rows));
      running = undefined;
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* lake.uuids).toEqual(uuidsOf(kept));
      yield* lake.expire;
      expect(yield* settled(lake)).toBe("idle");
      expect(yield* statusOf()).toEqual([true]);
    }),
  );

  it.effect.each([
    ["is hours away", { on: true, nextAt: 7_200_000 }],
    ["should have started long ago", { on: true, nextAt: -600_000 }],
    ["has no time", { on: true }],
  ] as const)("swaps at once when the next merge %s", ([, merging]) =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { kept, rows } = mixedDay();
      yield* lake.append(rows);
      yield* deletePerson();
      let asked = 0;
      lake.answerMerging(
        Effect.sync(() => {
          asked += 1;
          return "nextAt" in merging
            ? { ...merging, nextAt: Date.now() + merging.nextAt }
            : merging;
        }),
      );
      expect(yield* settled(lake)).toBe("waiting");
      expect(asked).toBe(1);
      expect(yield* lake.uuids).toEqual(uuidsOf(kept));
    }),
  );

  it.effect("still swaps when Cloudflare never says when it merges", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { kept, rows } = mixedDay();
      yield* lake.append(rows);
      yield* deletePerson();
      let asked = 0;
      lake.answerMerging(
        Effect.andThen(
          Effect.sync(() => {
            asked += 1;
          }),
          Effect.undefined,
        ),
      );
      expect(yield* settled(lake)).toBe("waiting");
      expect(asked).toBe(6);
      expect(yield* lake.uuids).toEqual(uuidsOf(kept));
    }),
  );

  it.effect("doesn't take a missing answer for the end of a merge", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { rows } = mixedDay();
      yield* lake.append(rows);
      yield* deletePerson();
      let asked = 0;
      lake.answerMerging(
        Effect.sync(() => {
          asked += 1;
          return asked === 1 ? { on: true, running: true } : undefined;
        }),
      );
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* lake.uuids).toEqual(uuidsOf(rows));
    }),
  );

  it.effect("writes a file again when it is removed during the wait", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { kept, rows } = mixedDay();
      yield* lake.append(rows);
      yield* deletePerson();
      let asked = 0;
      lake.answerMerging(
        Effect.gen(function* () {
          asked += 1;
          if (asked === 1) {
            const listed = (yield* lake.live).map((file) => file.file_path);
            const unlisted = lake
              .paths()
              .find(
                (path) =>
                  path.endsWith(".parquet") &&
                  !listed.some((name) => name.endsWith(path)),
              );
            lake.remove(unlisted ?? "none");
            return { on: true, running: true };
          }
          return { on: true };
        }),
      );
      expect(yield* settled(lake)).toBe("waiting");
      expect(asked).toBeGreaterThan(2);
      expect(yield* lake.uuids).toEqual(uuidsOf(kept));
    }),
  );

  it.effect("checks for a merge again after a refused swap", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { kept, rows } = mixedDay();
      const more = [event("another")];
      yield* lake.append(rows);
      yield* deletePerson();
      let running: true | undefined;
      lake.answerMerging(Effect.sync(() => ({ on: true, running })));
      lake.beforeNextCommit(
        Effect.andThen(
          lake.append(more),
          Effect.sync(() => {
            running = true;
          }),
        ),
      );
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* lake.uuids).toEqual(uuidsOf([...rows, ...more]));
      running = undefined;
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* lake.uuids).toEqual(uuidsOf([...kept, ...more]));
      yield* lake.expire;
      yield* sweep(lake);
      expect(yield* settled(lake)).toBe("idle");
      expect(yield* statusOf()).toEqual([true]);
    }),
  );

  it.effect("loses nothing when a merge that was running fails", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { kept, rows } = mixedDay();
      const more = [event("another")];
      yield* lake.append(rows);
      yield* lake.append(more);
      yield* deletePerson();
      const before = lake.paths();
      const finishMerge = yield* lake.startMerge;
      const merged = lake.paths().filter((path) => !before.includes(path));
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* Effect.flip(finishMerge)).toBeInstanceOf(CommitConflict);
      expect(yield* lake.uuids).toEqual(uuidsOf([...kept, ...more]));
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* statusOf()).toEqual([false]);
      yield* lake.expire;
      expect(yield* settled(lake)).toBe("idle");
      expect(yield* statusOf()).toEqual([false]);
      for (const path of merged) {
        lake.remove(path);
      }
      expect(yield* settled(lake)).toBe("idle");
      expect(yield* statusOf()).toEqual([true]);
    }),
  );
});
