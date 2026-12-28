import { expect, layer } from "@effect/vitest";
import { Deferred, Effect } from "effect";
import { AsyncResult, AtomRegistry } from "effect/reactivity";

import { invalidate, query } from "./atoms.ts";
import { ORIGIN, fakeApi } from "./testing/fake-api.ts";

const unused = fakeApi(ORIGIN, async () => new Response(null, { status: 404 }));

layer(unused)("query atoms", (it) => {
  it.effect("keeps a written value on screen while a refresh loads", () =>
    Effect.gen(function* test() {
      const second = yield* Deferred.make<string>();
      let loads = 0;
      const shown = query(
        Effect.suspend(() => {
          loads += 1;
          return loads > 1 ? Deferred.await(second) : Effect.succeed("server");
        }),
        { keys: ["shown"] },
      );
      const registry = yield* AtomRegistry.AtomRegistry;
      registry.mount(shown);
      registry.mount(invalidate);
      expect(
        yield* AtomRegistry.getResult(registry, shown, {
          suspendOnWaiting: true,
        }),
      ).toBe("server");

      registry.set(shown, "written");
      registry.set(invalidate, ["shown"]);
      const during = registry.get(shown);
      expect(during.waiting).toBe(true);
      expect(AsyncResult.getOrThrow(during)).toBe("written");

      yield* Deferred.succeed(second, "refreshed");
      expect(
        yield* AtomRegistry.getResult(registry, shown, {
          suspendOnWaiting: true,
        }),
      ).toBe("refreshed");
    }),
  );
});
