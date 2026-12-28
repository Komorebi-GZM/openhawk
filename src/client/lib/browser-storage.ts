import { Effect, Layer } from "effect";
import type { LazyArg } from "effect/Function";
import { KeyValueStore } from "effect/persistence";

const refused = (method: string) =>
  Effect.fail(
    new KeyValueStore.KeyValueStoreError({
      method,
      message: "Storage is not available",
    }),
  );

export const unavailableStorage: Layer.Layer<KeyValueStore.KeyValueStore> =
  Layer.succeed(
    KeyValueStore.KeyValueStore,
    KeyValueStore.makeStringOnly({
      get: () => refused("get"),
      set: () => refused("set"),
      remove: () => refused("remove"),
      clear: refused("clear"),
      size: refused("size"),
      keys: refused("keys"),
    }),
  );

export const storageLayer = (
  open: LazyArg<Storage | undefined>,
): Layer.Layer<KeyValueStore.KeyValueStore> =>
  Layer.unwrap(
    Effect.try(open).pipe(
      Effect.map((storage) =>
        storage === undefined
          ? unavailableStorage
          : KeyValueStore.layerStorage(() => storage),
      ),
      Effect.orElseSucceed(() => unavailableStorage),
    ),
  );

const browserStorage = storageLayer(() =>
  typeof window === "undefined" ? undefined : window.localStorage,
);

export const fromBrowserStorage = <Value>(
  read: Effect.Effect<Value, never, KeyValueStore.KeyValueStore>,
): Value => Effect.runSync(Effect.provide(read, browserStorage));
