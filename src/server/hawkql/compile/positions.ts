import { wholeNumber } from "../ast-walk.ts";
import type { Expr } from "../ast.ts";
import type { Engine } from "../printer.ts";
import { cast, constant, fail } from "./context.ts";
import { checkTogether, printChecked } from "./expanded.ts";
import type { Lowered } from "./types.ts";

export const atPosition = (
  clause: "GROUP BY" | "ORDER BY",
  written: Expr,
  value: Lowered,
  selected: readonly Lowered[],
): Lowered => {
  const number = wholeNumber(value.sql);
  if (
    number === undefined ||
    (wholeNumber(written) === undefined && written.kind !== "placeholder")
  ) {
    return value;
  }
  const column =
    value.sql.kind === "constant" ? selected[Number(number) - 1] : undefined;
  return (
    column ??
    fail(
      "syntax_error",
      `${clause} takes a selected column's number, 1 to ${selected.length}.`,
    )
  );
};

const clockKey = ({ clock }: Lowered): readonly Expr[] =>
  clock === undefined ? [] : [clock.sql];

export const groupKeys = (value: Lowered): readonly Expr[] =>
  wholeNumber(value.sql) === undefined
    ? [value.sql, ...clockKey(value)]
    : [cast(value.sql, "BIGINT")];

const splitsGroups = (
  keys: readonly Expr[],
  engine: Engine,
): ((key: Expr) => boolean) => {
  checkTogether(keys, engine);
  const printed = new Set(keys.map((key) => printChecked(key, engine)));
  const splits = (key: Expr): boolean =>
    key.kind !== "cast" ||
    (!printed.has(printChecked(key.expr, engine)) && splits(key.expr));
  return splits;
};

export const splittingKeys = (
  keys: readonly Expr[],
  engine: Engine,
): readonly Expr[] => {
  const splits = splitsGroups(keys, engine);
  return keys.filter((key) => splits(key));
};

export const distinctKeys = (
  selected: readonly Lowered[],
  engine: Engine,
): readonly Expr[] => {
  const splits = splitsGroups(
    selected.map(({ sql }) => sql),
    engine,
  );
  return [
    ...selected.flatMap(({ sql }, index) =>
      splits(sql) ? [constant(BigInt(index + 1))] : [],
    ),
    ...selected.flatMap((value) => clockKey(value)),
  ];
};
