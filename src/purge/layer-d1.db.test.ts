import { expect, layer } from "@effect/vitest";
import { sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { D1, d1ClientLayer } from "../db/d1.ts";
import { migratedD1 } from "../server/testing/databases.ts";
import { PurgeD1 } from "./layer-d1.ts";
import { Purge } from "./purge.ts";

const database = PurgeD1.pipe(
  Layer.provideMerge(Layer.unwrap(Effect.map(migratedD1, d1ClientLayer))),
);

layer(database, { excludeTestServices: true })(
  "expiring symbol sets on D1",
  (it) => {
    it.effect("keeps a set uploaded again while the old files go", () =>
      Effect.gen(function* () {
        const purge = yield* Purge;
        const { batch } = yield* D1;
        const upload = (key: string, at: string) =>
          Effect.asVoid(
            batch([
              sql`insert into error_tracking_symbol_sets
                  (project_id, ref, storage_key, content_hash, created_at)
                values (1, 'app.js', ${key}, 'hash', ${at})
                on conflict (project_id, ref) do update set last_used = ${at}`,
            ]),
          );
        yield* batch([
          sql`insert into projects (id, token, name) values (1, 'phc_a', 'a')`,
        ]);
        yield* upload("k-old", "2020-01-01T00:00:00.000Z");
        const removed: string[] = [];
        const expire = purge.expireSymbolSets(
          "2021-01-01T00:00:00.000Z",
          10,
          (keys) => {
            removed.push(...keys);
            return upload("k-new", "2026-01-01T00:00:00.000Z");
          },
        );
        expect(yield* expire).toBe(1);
        expect(removed).toEqual(["k-old"]);
        expect(yield* purge.symbolSets(1, 10)).toEqual([
          { storageKey: "k-new", pendingKey: null },
        ]);
      }),
    );
  },
);
