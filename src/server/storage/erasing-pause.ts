import { Config, Data, Effect, Option } from "effect";

export class InvalidPause extends Data.TaggedError("InvalidPause")<{
  readonly message: string;
}> {}

const invalid = () =>
  new InvalidPause({ message: "PAUSE_ERASING must be true or false." });

export const erasingPaused: Effect.Effect<boolean, InvalidPause> = Effect.gen(
  function* () {
    const value = Option.getOrElse(
      yield* Config.option(Config.String("PAUSE_ERASING")).pipe(
        Effect.mapError(invalid),
      ),
      () => "",
    );
    if (value === "true") {
      return true;
    }
    return value === "" || value === "false" ? false : yield* invalid();
  },
);
