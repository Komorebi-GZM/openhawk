import { Effect } from "effect";

import { foldStub } from "../../fold/fold-stub.ts";
import type { FoldNamespace } from "../../fold/fold-stub.ts";
import type {
  FoldResult,
  FoldRunner,
} from "../../server/storage/fold-runner.ts";
import { FoldUnavailable } from "../../server/storage/fold-runner.ts";

interface Folding {
  tick: () => Promise<FoldResult>;
  wake: () => Promise<void>;
}

const missing = new FoldUnavailable({
  message:
    "The BASIN_FOLD Durable Object binding is missing: the fold runs only there",
});

export const durableObjectFoldRunner = <Id>(
  namespace: FoldNamespace<Id, Folding> | undefined,
): FoldRunner["Service"] => {
  if (namespace === undefined) {
    return { tick: Effect.fail(missing), wake: Effect.fail(missing) };
  }
  const call = <Value>(run: (object: Folding) => Promise<Value>) =>
    Effect.tryPromise({
      try: () => run(foldStub(namespace)),
      catch: (cause) =>
        new FoldUnavailable({
          message: `BasinFold call failed: ${String(cause)}`,
        }),
    });
  return {
    tick: call((object) => object.tick()),
    wake: call((object) => object.wake()),
  };
};
