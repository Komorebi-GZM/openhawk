import { Effect } from "effect";

import type { ReplayStore } from "../storage/replay-store.ts";
import type { SessionChunk } from "../storage/snapshots.ts";
import { prepareReplay, streamAfterReplay } from "../storage/stream-replay.ts";

export const stageReplay = (
  store: ReplayStore["Service"],
  chunks: readonly SessionChunk[],
) =>
  Effect.tap(prepareReplay(chunks), () =>
    streamAfterReplay({ append: () => Effect.void }, store, chunks),
  );
