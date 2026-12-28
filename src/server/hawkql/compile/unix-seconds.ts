import type { Expr } from "../ast.ts";
import { binary, call, cast, constant } from "./context.ts";
import type { Lowered } from "./types.ts";
import { lowered, secondsTy } from "./types.ts";

const LAST_SECOND = 4_294_967_295n;

export const timeOfSeconds = (value: Lowered): Lowered => {
  const maybeNaN = value.ty.maybeNaN === true;
  const seconds: Expr = {
    kind: "case",
    whens: [
      ...(maybeNaN
        ? [{ condition: call("isnan", value.sql), result: constant(null) }]
        : []),
      {
        condition: binary("<", value.sql, constant(0n)),
        result: constant(0n),
      },
      {
        condition: binary(">", value.sql, constant(LAST_SECOND)),
        result: constant(LAST_SECOND),
      },
    ],
    otherwise:
      value.ty.base === "float"
        ? cast(call("trunc", value.sql), "BIGINT")
        : value.sql,
  };
  return lowered(
    cast(call("time_of_epoch", seconds), "TIMESTAMP"),
    secondsTy(value.ty.nullable || maybeNaN),
    [value],
  );
};
