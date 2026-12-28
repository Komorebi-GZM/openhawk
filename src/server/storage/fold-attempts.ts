import { Context, Effect, Option, Schema } from "effect";

import { StoredPosition } from "./basin-cursor.ts";

const FoldAttempt = Schema.Struct({
  cursor: Schema.NullOr(StoredPosition),
  stops: Schema.Finite,
  refusals: Schema.Finite,
  running: Schema.Boolean,
});
type FoldAttempt = typeof FoldAttempt.Type;

export interface Attempts {
  readonly last: Effect.Effect<FoldAttempt | null>;
  readonly save: (attempt: FoldAttempt) => Effect.Effect<void>;
}

export class FoldAttempts extends Context.Service<
  FoldAttempts,
  Attempts & {
    readonly ofLane: (
      projectId: number,
    ) => Attempts & { readonly forget: Effect.Effect<void> };
  }
>()("openhawk/FoldAttempts") {}

interface AttemptStorage {
  readonly get: (key: string) => Promise<unknown>;
  readonly put: (key: string, attempt: FoldAttempt) => Promise<void>;
  readonly delete: (key: string) => Promise<unknown>;
  readonly sync: () => Promise<void>;
}

const KEY = "fold-attempt";
const decode = Schema.decodeUnknownOption(FoldAttempt);

const attemptsAt = (storage: AttemptStorage, key: string): Attempts => ({
  last: Effect.map(
    Effect.promise(() => storage.get(key)),
    (saved) => Option.getOrNull(decode(saved)),
  ),
  save: (attempt) =>
    Effect.promise(() => storage.put(key, attempt).then(() => storage.sync())),
});

export const storedAttempts = (
  storage: AttemptStorage,
): FoldAttempts["Service"] => ({
  ...attemptsAt(storage, KEY),
  ofLane: (projectId) => {
    const key = `${KEY}:${projectId}`;
    return {
      ...attemptsAt(storage, key),
      forget: Effect.asVoid(Effect.promise(() => storage.delete(key))),
    };
  },
});
