import { Effect, Fiber, Option } from "effect";

import type { UploadedSet } from "../../symbol-sets/symbol-sets.ts";
import { MAX_SYMBOL_DATA_BYTES } from "../errors/symbol-data.ts";
import type { SymbolStore } from "./symbol-store.ts";
import { indexKey } from "./symbol-store.ts";

type Store = SymbolStore["Service"];
export type Reads = Pick<Store, "bytes" | "size">;

export const LOADS_AT_ONCE = 6;
export const MAX_BYTES_AT_ONCE = 1024 * 1024;
const SIZE_MS = 500;

interface Plan {
  readonly set: UploadedSet;
  readonly from?: "index" | "upload";
  readonly size: number;
}

const planOf = (store: Reads, set: UploadedSet) =>
  Effect.gen(function* planRead() {
    const prepared = yield* store.size(indexKey(set.storageKey));
    if (Option.isSome(prepared)) {
      return { set, from: "index" as const, size: prepared.value };
    }
    const size =
      set.contentLength === null
        ? yield* store.size(set.storageKey)
        : Option.some(set.contentLength);
    return {
      set,
      from: "upload" as const,
      size: Option.getOrElse(size, () => 0),
    };
  }).pipe(
    Effect.timeout(SIZE_MS),
    Effect.orElseSucceed(() => ({ set, size: MAX_BYTES_AT_ONCE })),
  );

export const plansOf = (
  store: Reads,
  sets: readonly UploadedSet[],
  inMemory: ReadonlySet<UploadedSet>,
) =>
  Effect.forEach(
    sets,
    (set): Effect.Effect<Plan> => {
      if (inMemory.has(set)) {
        return Effect.succeed({ set, size: 0 });
      }
      return sets.length - inMemory.size === 1
        ? Effect.succeed({ set, size: MAX_BYTES_AT_ONCE })
        : planOf(store, set);
    },
    { concurrency: LOADS_AT_ONCE },
  );

export const groupsOf = (plans: readonly Plan[]): readonly Plan[][] => {
  const groups: Plan[][] = [];
  let room = 0;
  for (const plan of plans) {
    const group = groups.at(-1);
    if (
      group === undefined ||
      group.length === LOADS_AT_ONCE ||
      plan.size > room
    ) {
      groups.push([plan]);
      room = MAX_BYTES_AT_ONCE;
    } else {
      group.push(plan);
    }
    room -= plan.size;
  }
  return groups;
};

export const readAhead = (store: Reads, group: readonly Plan[]) =>
  Effect.gen(function* readGroup() {
    const sizes = new Map<string, ReturnType<Reads["size"]>>();
    const read = new Map<string, ReturnType<Reads["bytes"]>>();
    for (const { set, from, size } of group) {
      const key = from === "index" ? indexKey(set.storageKey) : set.storageKey;
      if (from === "upload") {
        read.set(indexKey(key), Effect.succeedNone);
        sizes.set(key, Effect.succeedSome(size));
      } else if (set.contentLength !== null) {
        sizes.set(set.storageKey, Effect.succeedSome(set.contentLength));
      }
      if (from !== undefined && size <= MAX_SYMBOL_DATA_BYTES) {
        read.set(key, Fiber.join(yield* Effect.forkChild(store.bytes(key))));
      }
    }
    const reads: Reads = {
      bytes: (key) => read.get(key) ?? store.bytes(key),
      size: (key) => sizes.get(key) ?? store.size(key),
    };
    return reads;
  });
