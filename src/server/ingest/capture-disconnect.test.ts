import { expect, layer } from "@effect/vitest";
import { Deferred, Effect } from "effect";

import { serve, testApp } from "../testing/app.ts";
import { EventSink } from "./event-sink.ts";

layer(testApp)("capture disconnect", (it) => {
  it.effect("keeps a capture alive until it's stored after a disconnect", () =>
    Effect.gen(function* test() {
      const writing = yield* Deferred.make<boolean>();
      const release = yield* Deferred.make<boolean>();
      const kept: Promise<unknown>[] = [];
      const disconnect = new AbortController();
      let stored = false;
      yield* Effect.forkChild(
        serve(
          new Request("https://openhawk.test/e/", {
            method: "POST",
            body: JSON.stringify({
              event: "x",
              properties: { token: "phc_a", distinct_id: "u" },
            }),
            signal: disconnect.signal,
          }),
          {
            sink: EventSink.of({
              write: () =>
                Effect.andThen(
                  Deferred.succeed(writing, true),
                  Effect.andThen(
                    Deferred.await(release),
                    Effect.sync(() => {
                      stored = true;
                    }),
                  ),
                ),
            }),
            keepAlive: (work) => {
              kept.push(work);
            },
          },
        ),
      );
      yield* Deferred.await(writing);
      disconnect.abort();
      expect(kept).toHaveLength(1);
      yield* Deferred.succeed(release, true);
      yield* Effect.promise(() => Promise.all(kept));
      expect(stored).toBe(true);
    }),
  );
});
