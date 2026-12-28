import { Effect } from "effect";
import { KeyValueStore } from "effect/persistence";

const KEY = "openhawk-project";

export const lastProject: Effect.Effect<
  number | null,
  never,
  KeyValueStore.KeyValueStore
> = KeyValueStore.KeyValueStore.use((store) => store.get(KEY)).pipe(
  Effect.map((stored) => {
    const id = Number(stored);
    return Number.isInteger(id) && id > 0 ? id : null;
  }),
  Effect.orElseSucceed(() => null),
);

export const saveLastProject = (
  projectId: number,
): Effect.Effect<void, never, KeyValueStore.KeyValueStore> =>
  KeyValueStore.KeyValueStore.use((store) =>
    store.set(KEY, String(projectId)),
  ).pipe(Effect.ignore);
