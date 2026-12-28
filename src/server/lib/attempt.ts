import { Result } from "effect";

export const attempt = <Value, Expected, Unexpected>(
  run: () => Result.Result<Value, Expected>,
  unexpected: (cause: unknown) => Unexpected,
): Result.Result<Value, Expected | Unexpected> =>
  Result.flatMap(
    Result.try({ try: run, catch: unexpected }),
    (result) => result,
  );
