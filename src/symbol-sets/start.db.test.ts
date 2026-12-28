import { expect } from "@effect/vitest";
import { Data, Deferred, Effect, Exit, Fiber, Option } from "effect";

import { onEachDatabase, portableSql } from "../server/testing/databases.ts";
import { addProject } from "../server/testing/projects.ts";
import { release, seedShop } from "../server/testing/symbol-sets.ts";
import { SymbolSets } from "./symbol-sets.ts";
import type { ExistingSet, IssuedUpload } from "./symbol-sets.ts";

const UNKNOWN = "00000000-0000-4000-8000-000000000000";

class Refused extends Data.TaggedError("Refused") {}

const setId = (index: number) =>
  `0193f6d2-7c1e-4000-8000-${String(index).padStart(12, "0")}`;

const upload = (
  ref: string,
  index: number,
  fields: Partial<IssuedUpload> = {},
): IssuedUpload => ({
  id: setId(index),
  ref,
  releaseId: null,
  storageKey: `key-${index}`,
  contentLength: 10,
  tokenHash: `token-${index}`,
  replacing: false,
  ...fields,
});

const request = (refs: readonly string[], projectId = 1) => ({
  projectId,
  refs,
  ttlSeconds: 3600,
});

const started = (...issued: readonly IssuedUpload[]) =>
  Effect.gen(function* () {
    const sets = yield* SymbolSets;
    return yield* sets.start(request(issued.map(({ ref }) => ref)), () =>
      Effect.succeed({ bound: [], issued, replaced: [] }),
    );
  });

const finished = (id: string, pendingKey: string | null, contentHash = "one") =>
  Effect.gen(function* () {
    const sets = yield* SymbolSets;
    const [set] = yield* sets.byIds(1, [id]);
    return yield* sets.finish([
      {
        projectId: 1,
        id,
        storageKey: set?.storageKey ?? "",
        pendingKey,
        contentHash,
      },
    ]);
  });

onEachDatabase("SymbolSets", (it) => {
  it.effect("starts hundreds of uploads at once", () =>
    Effect.gen(function* () {
      const sets = yield* SymbolSets;
      yield* addProject("phc_a");
      const issued = Array.from({ length: 300 }, (_item, index) =>
        upload(`chunk-${index}`, index),
      );
      const { ids } = yield* started(...issued);
      expect(ids.get("chunk-299")).toBe(setId(299));
      const refs = issued.map(({ ref }) => ref);
      expect(yield* sets.existing(1, refs)).toHaveLength(300);
      expect(yield* sets.byIds(1, [...ids.values()])).toHaveLength(300);
      expect(yield* sets.existing(2, refs)).toEqual([]);
      expect(yield* sets.existing(1, [])).toEqual([]);
      expect(yield* sets.byIds(1, [])).toEqual([]);
    }),
  );

  it.effect("keeps one set when several callers start the same chunk", () =>
    Effect.gen(function* () {
      const sets = yield* SymbolSets;
      yield* addProject("phc_a");
      const answers = yield* Effect.forEach(
        [1, 2, 3, 4],
        (index) =>
          sets.start(request(["chunk"]), (found) =>
            Effect.succeed({
              bound: [],
              issued: [
                upload("chunk", index, { id: found[0]?.id ?? setId(index) }),
              ],
              replaced: [],
            }),
          ),
        { concurrency: "unbounded" },
      );
      const stored = yield* sets.existing(1, ["chunk"]);
      expect(stored).toHaveLength(1);
      expect(new Set(answers.map(({ ids }) => ids.get("chunk")))).toEqual(
        new Set([stored[0]?.id]),
      );
    }),
  );

  it.effect("keeps a set finished while another first start was planned", () =>
    Effect.gen(function* () {
      const sets = yield* SymbolSets;
      yield* addProject("phc_a");
      const planned = yield* Deferred.make<void>();
      const resumed = yield* Deferred.make<void>();
      const late = yield* Effect.forkChild(
        sets.start(request(["other", "chunk"]), (found) =>
          Effect.gen(function* () {
            const known = new Set(found.map(({ ref }) => ref));
            yield* Deferred.done(planned, Exit.void);
            yield* Deferred.await(resumed);
            return {
              bound: [],
              issued: [upload("other", 2), upload("chunk", 3)].filter(
                ({ ref }) => !known.has(ref),
              ),
              replaced: [],
            };
          }),
        ),
      );
      yield* Deferred.await(planned);
      yield* started(upload("chunk", 1));
      expect(yield* finished(setId(1), null)).toBe(true);
      yield* Deferred.done(resumed, Exit.void);
      const { ids } = yield* Fiber.join(late);
      expect([...ids]).toEqual([["other", setId(2)]]);
      expect(yield* sets.existing(1, ["other", "chunk"])).toMatchObject([
        { ref: "chunk", id: setId(1), storageKey: "key-1", contentHash: "one" },
        { ref: "other", id: setId(2), storageKey: "key-2", contentHash: null },
      ]);
    }),
  );

  it.effect("writes nothing when the plan is refused", () =>
    Effect.gen(function* () {
      const sets = yield* SymbolSets;
      yield* addProject("phc_a");
      yield* started(upload("chunk", 1));
      const before = yield* sets.existing(1, ["chunk"]);
      const times = portableSql(
        "select last_used, upload_expires_at from error_tracking_symbol_sets",
      );
      yield* portableSql(
        "update error_tracking_symbol_sets set last_used = '2026-01-02T03:04:05.000Z'",
      );
      const timesBefore = yield* times;
      let seen: readonly ExistingSet[] = [];
      const refused = yield* Effect.flip(
        sets.start(request(["chunk"]), (found) => {
          seen = found;
          return Effect.fail(new Refused());
        }),
      );
      expect(refused).toBeInstanceOf(Refused);
      expect(seen).toEqual(before);
      expect(yield* sets.existing(1, ["chunk"])).toEqual(before);
      expect(yield* times).toEqual(timesBefore);
      expect(
        yield* sets.pending({
          projectId: 1,
          id: setId(1),
          tokenHash: "token-1",
        }),
      ).toEqual(Option.some({ storageKey: "key-1", contentLength: 10 }));
    }),
  );

  it.effect("binds a release only within the caller's project", () =>
    Effect.gen(function* () {
      const sets = yield* SymbolSets;
      yield* seedShop;
      const releaseId = yield* release("one");
      yield* started(upload("chunk", 1));
      const bind = (projectId: number) =>
        sets.start(request([], projectId), () =>
          Effect.succeed({
            bound: [{ id: setId(1), releaseId }],
            issued: [],
            replaced: [],
          }),
        );
      const bound = Effect.map(
        sets.existing(1, ["chunk"]),
        ([set]) => set?.releaseId,
      );
      yield* bind(2);
      expect(yield* bound).toBeNull();
      yield* bind(1);
      expect(yield* bound).toBe(releaseId);
    }),
  );

  it.effect("finishes only the upload it was started for", () =>
    Effect.gen(function* () {
      const sets = yield* SymbolSets;
      yield* addProject("phc_a");
      const id = setId(1);
      yield* started(upload("chunk", 1));
      expect(yield* finished(id, "key-2")).toBe(false);
      expect(yield* finished(UNKNOWN, null)).toBe(false);
      expect(yield* finished(id, null)).toBe(true);
      yield* started(
        upload("chunk", 2, { id, contentLength: 20, replacing: true }),
      );
      const pending = (tokenHash: string) =>
        sets.pending({ projectId: 1, id: id.toUpperCase(), tokenHash });
      expect(yield* pending("token-1")).toEqual(Option.none());
      expect(yield* pending("token-2")).toEqual(
        Option.some({ storageKey: "key-2", contentLength: 20 }),
      );
      expect(yield* finished(id, null, "two")).toBe(false);
      expect(yield* finished(id, "key-2", "two")).toBe(true);
      expect(yield* sets.uploaded([{ project_id: 1, ref: "chunk" }])).toEqual([
        {
          projectId: 1,
          ref: "chunk",
          storageKey: "key-2",
          contentHash: "two",
          contentLength: 20,
        },
      ]);
    }),
  );

  it.effect("looks up finished sets by project and ref together", () =>
    Effect.gen(function* () {
      const sets = yield* SymbolSets;
      yield* addProject("phc_a");
      yield* addProject("phc_b");
      yield* started(upload("done", 1), upload("waiting", 2));
      yield* finished(setId(1), null);
      const found = (project: number, ref: string) =>
        Effect.map(sets.uploaded([{ project_id: project, ref }]), (rows) =>
          rows.map((row) => row.ref),
        );
      expect(yield* found(1, "done")).toEqual(["done"]);
      expect(yield* found(1, "waiting")).toEqual([]);
      expect(yield* found(2, "done")).toEqual([]);
      expect(yield* sets.uploaded([])).toEqual([]);
    }),
  );
});
