import { expect } from "@effect/vitest";
import { Effect, Exit } from "effect";

import { onEachDatabase, portableSql } from "../server/testing/databases.ts";
import { addProject } from "../server/testing/projects.ts";
import {
  bucket,
  cleanUp,
  lastUsedHoursAgo,
  post,
  put,
  seedShop,
  startOne,
  storedSets,
  UPLOAD,
} from "../server/testing/symbol-sets.ts";
import { SymbolSets } from "../symbol-sets/symbol-sets.ts";
import { Purge } from "./purge.ts";

const DAY_MS = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

onEachDatabase("Symbol set expiry", (it) => {
  it.effect("never serves a symbol set again once its file is gone", () =>
    Effect.gen(function* () {
      const purge = yield* Purge;
      const sets = yield* SymbolSets;
      yield* addProject("phc_a");
      yield* portableSql(
        `insert into error_tracking_symbol_sets (project_id, ref, storage_key, content_hash, created_at)
          values (1, 'old', 'k-old', 'abc1', '${ago(31 * DAY_MS)}')`,
      );
      const files = new Set(["k-old"]);
      const remove = (keys: readonly string[]) =>
        Effect.sync(() => {
          for (const key of keys) {
            files.delete(key);
          }
        });
      const before = ago(30 * DAY_MS);
      const stopped = yield* Effect.exit(
        purge.expireSymbolSets(before, 10, (keys) =>
          Effect.andThen(remove(keys), Effect.die("stopped")),
        ),
      );
      expect(Exit.isFailure(stopped)).toBe(true);
      expect(files.size).toBe(0);
      expect(yield* sets.existing(1, ["old"])).toEqual([]);
      expect(yield* sets.uploaded([{ project_id: 1, ref: "old" }])).toEqual([]);
      expect(yield* purge.symbolSets(1, 10)).toEqual([
        { storageKey: "k-old", pendingKey: null },
      ]);
      expect(yield* purge.expireSymbolSets(before, 10, remove)).toBe(1);
      expect(yield* purge.symbolSets(1, 10)).toEqual([]);
    }),
  );

  it.effect("refuses to finish an upload that expired first", () =>
    Effect.gen(function* () {
      const purge = yield* Purge;
      yield* seedShop;
      const { id, putUrl } = yield* startOne("chunk-a");
      expect((yield* put(putUrl, UPLOAD)).status).toBe(200);
      yield* lastUsedHoursAgo(31 * 24);
      const failed = purge.expireSymbolSets(ago(30 * DAY_MS), 10, () =>
        Effect.fail("R2 is down"),
      );
      expect(yield* Effect.flip(failed)).toBe("R2 is down");
      expect(
        yield* post("/symbol_sets/bulk_finish_upload", {
          content_hashes: { [id]: "abc1" },
        }),
      ).toMatchObject({ status: 400, body: { code: "symbol_set_not_found" } });
      yield* cleanUp;
      expect(bucket.objects.size).toBe(0);
      expect(yield* storedSets).toEqual([]);
    }),
  );

  it.effect("counts a set once when two cleanups overlap", () =>
    Effect.gen(function* () {
      const purge = yield* Purge;
      yield* addProject("phc_a");
      yield* portableSql(
        `insert into error_tracking_symbol_sets (project_id, ref, storage_key, created_at)
          values (1, 'old', 'k-old', '${ago(31 * DAY_MS)}')`,
      );
      const before = ago(30 * DAY_MS);
      const counts: number[] = [];
      const second = Effect.map(
        purge.expireSymbolSets(before, 10, () => Effect.void),
        (count) => {
          counts.push(count);
        },
      );
      counts.push(yield* purge.expireSymbolSets(before, 10, () => second));
      expect(counts).toEqual([1, 0]);
    }),
  );
});
