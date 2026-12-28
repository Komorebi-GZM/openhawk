import { Context, Data, Effect, Schema } from "effect";

import type { FoldTickReport } from "./fold-telemetry.ts";

export type FoldResult = Data.TaggedEnum<{
  Folded: { readonly report?: FoldTickReport };
  Overlapped: object;
  Failed: { readonly error: string; readonly report?: FoldTickReport };
}>;
export const FoldResult = Data.taggedEnum<FoldResult>();

export class FoldUnavailable extends Schema.TaggedError<FoldUnavailable>()(
  "FoldUnavailable",
  { message: Schema.String },
) {}

export class FoldRunner extends Context.Service<
  FoldRunner,
  {
    readonly tick: Effect.Effect<FoldResult, FoldUnavailable>;
    readonly wake: Effect.Effect<void, FoldUnavailable>;
  }
>()("openhawk/FoldRunner") {}

export const wakeOrWarn = (runner: FoldRunner["Service"]) =>
  Effect.catch(runner.wake, (error) =>
    Effect.logWarning("Basin fold wake failed", error),
  );

export const WakeFold = Context.Reference<Effect.Effect<void>>(
  "openhawk/WakeFold",
  { defaultValue: () => Effect.void },
);
