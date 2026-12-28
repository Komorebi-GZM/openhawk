import { expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import * as app from "../testing/app.ts";
import type { IngestEvent } from "./envelope.ts";
import { EventSink } from "./event-sink.ts";
import recorded from "./sdk-requests.fixture.json" with { type: "json" };

layer(app.testApp)("requests old PostHog SDKs send", (it) => {
  it.effect.each(recorded)(
    "stores the events of $sdk as PostHog does",
    ({ requests, stored }) =>
      Effect.gen(function* test() {
        const written: IngestEvent[] = [];
        const sink = EventSink.of({
          write: (events) =>
            Effect.sync(() => {
              written.push(...events);
            }),
        });
        for (const { path, body } of requests) {
          const answer = yield* app.call(
            path,
            { method: "POST", body: JSON.stringify(body) },
            { sink },
          );
          expect(answer.status).toBe(200);
        }
        expect(written).toHaveLength(stored.length);
        for (const event of stored) {
          expect(
            written.find(({ event: name }) => name === event.event),
          ).toMatchObject(event);
        }
      }),
  );
});
