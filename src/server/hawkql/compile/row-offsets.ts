import type { Call, Expr, WindowSpec } from "../ast.ts";
import { coalesce, constant, fail } from "./context.ts";
import { typeDefault } from "./fields.ts";
import { need } from "./spec.ts";
import type { Lowered } from "./types.ts";
import { lowered, unify } from "./types.ts";

interface RowOffset {
  readonly direction: "lag" | "lead";
  readonly inFrame: boolean;
}

export const ROW_OFFSETS: ReadonlyMap<string, RowOffset> = new Map([
  ["lag", { direction: "lag", inFrame: false }],
  ["lead", { direction: "lead", inFrame: false }],
  ["lagInFrame", { direction: "lag", inFrame: true }],
  ["leadInFrame", { direction: "lead", inFrame: true }],
]);

const reaches = (
  { direction, inFrame }: RowOffset,
  { frame, orderBy }: WindowSpec,
): boolean => {
  if (frame === undefined) {
    return direction === "lag" || (!inFrame && orderBy.length > 0);
  }
  const end = frame.end?.kind ?? "currentRow";
  return (
    frame.start.kind === "unboundedPreceding" &&
    (end === "unboundedFollowing" ||
      (direction === "lag" && end === "currentRow"))
  );
};

const fallbackOf = (
  name: string,
  value: Lowered,
  given: Lowered | undefined,
  inFrame: boolean,
): Expr | undefined => {
  if (given === undefined) {
    return inFrame && !value.ty.nullable ? typeDefault(value.ty) : undefined;
  }
  return unify(value.ty, given.ty)?.base === value.ty.base
    ? given.sql
    : fail(
        "type_mismatch",
        `${name}() needs a default of the same type as its value.`,
      );
};

export const lowerRowOffset = (
  node: Call,
  offset: RowOffset,
  args: readonly Lowered[],
  over: WindowSpec | undefined,
): Lowered => {
  const { name, position } = node;
  if (over === undefined) {
    return fail("syntax_error", `${name}() needs OVER (…).`, position);
  }
  if (node.distinct) {
    return fail(
      "unsupported_syntax",
      "DISTINCT is only supported in count().",
      position,
    );
  }
  if (args.length === 0 || args.length > 3) {
    return fail("wrong_arity", `${name}() takes 1 to 3 arguments.`, position);
  }
  const value = need(args, 0);
  if (args.some((arg) => arg.window) || value.ty.base === "boolean") {
    return fail(
      "unsupported_syntax",
      `${name}() can't read a boolean or another window function.`,
      position,
    );
  }
  const rows = args[1]?.sql ?? constant(1n);
  if (
    rows.kind !== "constant" ||
    typeof rows.value !== "bigint" ||
    rows.value < 0n
  ) {
    return fail(
      "unsupported_syntax",
      `${name}() needs a constant number of rows of 0 or more.`,
      position,
    );
  }
  if (!reaches(offset, over)) {
    return fail(
      "unsupported_syntax",
      `${name}() works with ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING.`,
      position,
    );
  }
  const fallback = fallbackOf(name, value, args[2], offset.inFrame);
  const inside = value.ty.nullable && fallback !== undefined;
  if (inside && fallback.kind !== "constant") {
    return fail(
      "unsupported_syntax",
      `${name}() needs a constant default for a value that can be null.`,
      position,
    );
  }
  const { frame: _frame, ...window } = over;
  const read: Expr = {
    kind: "call",
    name: offset.direction,
    args: [value.sql, rows, ...(inside ? [fallback] : [])],
    distinct: false,
    over: window,
  };
  return {
    ...lowered(
      inside || fallback === undefined ? read : coalesce(read, fallback),
      {
        ...value.ty,
        nullable:
          value.ty.nullable ||
          fallback === undefined ||
          (args[2]?.ty.nullable ?? false),
      },
      args,
    ),
    window: true,
  };
};
