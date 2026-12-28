import { Clock, Duration, Effect } from "effect";

import { eraserStub } from "../../fold/fold-stub.ts";
import type { FoldNamespace } from "../../fold/fold-stub.ts";
import type { EraseReply } from "../../server/storage/event-eraser.ts";

const STOPS_AFTER = Duration.minutes(12);

interface Eraser {
  erase: () => Promise<EraseReply>;
}

export const eraseThroughObject = <Id>(
  namespace: FoldNamespace<Id, Eraser>,
  at: Date,
) =>
  Effect.gen(function* () {
    const until = at.getTime() + Duration.toMillis(STOPS_AFTER);
    let reply: EraseReply = "more";
    while (reply === "more" && (yield* Clock.currentTimeMillis) < until) {
      reply = yield* Effect.promise(() => eraserStub(namespace).erase());
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logError(
        "deleted events not erased, the next run tries again",
        cause,
      ),
    ),
  );
