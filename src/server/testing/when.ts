import { Effect } from "effect";

export const when = (check: () => boolean): Effect.Effect<void> =>
  Effect.asVoid(
    Effect.repeat(Effect.andThen(Effect.yieldNow, Effect.sync(check)), {
      until: (done) => done,
    }),
  );
