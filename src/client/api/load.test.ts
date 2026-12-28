import { describe, expect, it } from "@effect/vitest";
import { isNotFound } from "@tanstack/react-router";
import { Data, Deferred, Effect, Schema } from "effect";
import { Atom, AtomRegistry } from "effect/reactivity";

import { ApiError } from "@/server/api/errors";

import { NotSentToBrowser, load, nothing, query, read } from "./atoms.ts";
import { personAtom } from "./persons.ts";
import { statusOf } from "./request.ts";
import { ORIGIN, fakeApi } from "./testing/fake-api.ts";

const answering = (status: number) =>
  fakeApi(ORIGIN, async () =>
    Response.json(
      { type: "server_error", code: "failed", detail: "Failed." },
      { status },
    ),
  );

const failed = (status: number) =>
  new ApiError({ status, type: "server_error", code: "failed", detail: "" });

const inBrowser = (atoms: AtomRegistry.AtomRegistry) => ({
  atoms,
  stage: { kind: "browser" } as const,
});

class Thrown extends Data.TaggedError("Thrown")<{ readonly error: unknown }> {}

const rejection = (loading: Promise<void> | undefined) =>
  Effect.tryPromise({
    try: async () => loading,
    catch: (error) => new Thrown({ error }),
  }).pipe(
    Effect.flip,
    Effect.map(({ error }) => error),
  );

describe("route loads", () => {
  it.effect("let a route show at once when its data is already loaded", () =>
    Effect.gen(function* test() {
      const answer = yield* Deferred.make<string>();
      const shown = Atom.make(Deferred.await(answer));
      const registry = AtomRegistry.make();
      const reads = { critical: read(shown), deferred: Effect.void };
      const cold = load(inBrowser(registry), "enter", reads);
      expect(cold).toBeInstanceOf(Promise);
      yield* Deferred.succeed(answer, "loaded");
      yield* Effect.promise(async () => cold);
      expect(load(inBrowser(registry), "enter", reads)).toBeUndefined();
      registry.dispose();
    }),
  );

  it.effect("turn a missing item into the router's not-found", () =>
    Effect.gen(function* test() {
      const registry = yield* AtomRegistry.AtomRegistry;
      const person = personAtom({ projectId: 7, personId: "gone" });
      const reads = { critical: read(person), deferred: Effect.void };
      expect(
        isNotFound(yield* rejection(load(inBrowser(registry), "enter", reads))),
      ).toBe(true);
    }).pipe(Effect.provide(answering(404))),
  );

  it.effect("give any other failure to the router's error page", () =>
    Effect.gen(function* test() {
      const registry = yield* AtomRegistry.AtomRegistry;
      const person = personAtom({ projectId: 7, personId: "broken" });
      const reads = { critical: read(person), deferred: Effect.void };
      const error = yield* rejection(load(inBrowser(registry), "enter", reads));
      expect(isNotFound(error)).toBe(false);
      expect(statusOf(error)).toBe(503);
    }).pipe(Effect.provide(answering(503))),
  );

  it.effect.each(["too_much_data", "read_unprocessable"])(
    "leave the page and its date picker up when a read is refused as %s",
    (code) =>
      Effect.gen(function* test() {
        const registry = AtomRegistry.make();
        const refused = Atom.make(
          Effect.fail(
            new ApiError({
              status: 400,
              type: "validation_error",
              code,
              detail: "Choose a shorter date range.",
            }),
          ),
        );
        yield* Effect.promise(async () =>
          load(inBrowser(registry), "enter", {
            critical: read(refused),
            deferred: nothing,
          }),
        );
        registry.dispose();
      }),
  );

  it.effect("don't fail a preload or a search change", () =>
    Effect.sync(() => {
      const registry = AtomRegistry.make();
      const broken = Atom.make(Effect.fail(failed(503)));
      const reads = { critical: read(broken), deferred: read(broken) };
      expect(load(inBrowser(registry), "preload", reads)).toBeUndefined();
      expect(load(inBrowser(registry), "stay", reads)).toBeUndefined();
      registry.dispose();
    }),
  );

  it.effect("load a failed read again", () =>
    Effect.gen(function* test() {
      const registry = AtomRegistry.make();
      let runs = 0;
      const flaky = Atom.make(
        Effect.suspend(() => {
          runs += 1;
          return runs === 1 ? Effect.fail(failed(503)) : Effect.succeed("ok");
        }),
      );
      registry.mount(flaky);
      yield* Effect.flip(AtomRegistry.getResult(registry, flaky));
      expect(
        yield* read(flaky).pipe(
          Effect.provideService(AtomRegistry.AtomRegistry, registry),
        ),
      ).toBe("ok");
      registry.dispose();
    }),
  );

  it.effect(
    "wait on the server for the critical reads and start nothing else",
    () =>
      Effect.gen(function* test() {
        const registry = AtomRegistry.make();
        let deferredRuns = 0;
        const shown = Atom.make(Effect.succeed("shown"));
        const later = Atom.make(
          Effect.sync(() => {
            deferredRuns += 1;
            return "later";
          }),
        );
        yield* Effect.promise(async () =>
          load({ atoms: registry, stage: { kind: "server" } }, "enter", {
            critical: read(shown),
            deferred: read(later),
          }),
        );
        expect(registry.get(shown)).toMatchObject({ _tag: "Success" });
        expect(deferredRuns).toBe(0);
        registry.dispose();
      }),
  );

  it.effect(
    "fail on the server when a critical read has no serial key, even inside an exit",
    () =>
      Effect.gen(function* test() {
        const registry = yield* AtomRegistry.AtomRegistry;
        const onServer = {
          atoms: registry,
          stage: { kind: "server" },
        } as const;
        const sent = query(Effect.succeed("sent"), {
          serial: { key: "sent", schema: Schema.String },
        });
        yield* Effect.promise(async () =>
          load(onServer, "enter", {
            critical: Effect.exit(read(sent)),
            deferred: nothing,
          }),
        );
        const kept = query(Effect.succeed("kept"));
        const error = yield* rejection(
          load(onServer, "enter", {
            critical: Effect.exit(read(kept)),
            deferred: nothing,
          }),
        );
        expect(error).toBeInstanceOf(NotSentToBrowser);
      }).pipe(Effect.provide(answering(200))),
  );
});
