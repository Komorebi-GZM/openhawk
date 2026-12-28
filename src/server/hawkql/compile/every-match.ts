import type { Expr } from "../ast.ts";
import { binary, call, cast, coalesce, constant } from "./context.ts";

const BETWEEN = "\u{FDD0}";
const REPLACED = "\u{FFFD}";

/** Every match, by leaving only the matches and a mark after each, then cutting off what follows the last. */
export const everyMatch = (source: Expr, pattern: string): Expr => {
  const pieces = call(
    "array_split",
    call(
      "regexp_replace",
      call("translate", source, constant(BETWEEN), constant(REPLACED)),
      constant(`(?s).*?(?:${pattern})`),
      constant(`$1${BETWEEN}`),
      constant("g"),
    ),
    constant(BETWEEN),
  );
  return coalesce(
    call(
      "array_slice",
      pieces,
      constant(1n),
      binary("-", cast(call("array_length", pieces), "BIGINT"), constant(1n)),
    ),
    call("array_of"),
  );
};
