import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber, Schema } from "effect";
import { AsyncResult, AtomRegistry } from "effect/reactivity";

import type { ApiKey } from "./keys.ts";
import { createKey, keysAtom } from "./keys.ts";
import { ORIGIN, fakeApi } from "./testing/fake-api.ts";

const madeKey = (label: string): ApiKey => ({
  id: label,
  label,
  description: null,
  value: "phx_made",
  mask_value: "phx_...made",
  created_at: "2026-12-11T00:00:00Z",
  last_used_at: null,
  scopes: ["*"],
  scoped_teams: [7],
  scoped_organizations: [],
  last_rolled_at: null,
  expires_at: null,
  user_distinct_id: null,
  current_organization_id: null,
  current_team_id: null,
});

const asked = (signal: PromiseWithResolvers<void> | undefined) =>
  Effect.promise(async () => signal?.promise);

const fakeKeysApi = () => {
  const stored: ApiKey[] = [];
  const lists: AbortSignal[] = [];
  const creates: AbortSignal[] = [];
  const listSeen = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
  ];
  const createAsked = Promise.withResolvers<void>();
  const firstLoad = Promise.withResolvers<void>();
  const staleServed = Promise.withResolvers<void>();
  const create = Promise.withResolvers<void>();
  const layer = fakeApi(ORIGIN, async (request) => {
    if (request.method === "POST") {
      creates.push(request.signal);
      createAsked.resolve();
      const { label } = Schema.decodeUnknownSync(
        Schema.Struct({ label: Schema.String }),
      )(await request.json());
      await create.promise;
      const made = madeKey(label);
      stored.push(made);
      return Response.json(made, { status: 201 });
    }
    const seen = [...stored];
    lists.push(request.signal);
    listSeen[lists.length - 1]?.resolve();
    if (lists.length === 1) {
      await firstLoad.promise;
      staleServed.resolve();
    }
    return Response.json(seen);
  });
  return {
    lists,
    creates,
    listAsked: (count: number) => asked(listSeen[count - 1]),
    created: asked(createAsked),
    firstLoad,
    staleServed,
    create,
    layer,
  };
};

describe("personal API key list", () => {
  it.effect("shows a key created while the list was still loading", () => {
    const keys = fakeKeysApi();
    return Effect.gen(function* test() {
      const { lists, listAsked, firstLoad, staleServed, create } = keys;
      create.resolve();
      const creating = createKey(7);
      const registry = yield* AtomRegistry.AtomRegistry;
      registry.mount(keysAtom);
      registry.mount(creating);
      yield* listAsked(1);
      expect(lists).toHaveLength(1);

      registry.set(creating, { label: "made while loading", scopes: ["*"] });
      yield* AtomRegistry.getResult(registry, creating, {
        suspendOnWaiting: true,
      });
      yield* listAsked(2);
      expect(lists).toHaveLength(2);
      expect(lists[0]?.aborted).toBe(true);
      const listed = yield* AtomRegistry.getResult(registry, keysAtom, {
        suspendOnWaiting: true,
      });
      expect(listed.map((key) => key.label)).toEqual(["made while loading"]);

      firstLoad.resolve();
      yield* Effect.promise(() => staleServed.promise);
      yield* Effect.yieldNow;
      const after = registry.get(keysAtom);
      expect(AsyncResult.isSuccess(after)).toBe(true);
      expect(AsyncResult.isWaiting(after)).toBe(false);
      expect(AsyncResult.getOrThrow(after).map((key) => key.label)).toEqual([
        "made while loading",
      ]);
    }).pipe(Effect.provide(keys.layer));
  });

  it.effect(
    "keeps a create running after the page that started it unmounts",
    () => {
      const { creates, created, create, layer } = fakeKeysApi();
      return Effect.gen(function* test() {
        const creating = createKey(7);
        const registry = yield* AtomRegistry.AtomRegistry;
        const page = registry.mount(creating);
        registry.set(creating, { label: "made then left", scopes: ["*"] });
        const settled = yield* AtomRegistry.getResult(registry, creating, {
          suspendOnWaiting: true,
        }).pipe(Effect.forkChild({ startImmediately: true }));
        yield* created;
        expect(creates).toHaveLength(1);

        page();
        expect(registry.ensureNode(creating).canBeRemoved).toBe(false);
        expect(creates[0]?.aborted).toBe(false);

        create.resolve();
        const exit = yield* Fiber.await(settled);
        expect(Exit.isSuccess(exit)).toBe(true);
      }).pipe(Effect.provide(layer));
    },
  );
});
