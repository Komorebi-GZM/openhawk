import type { InList } from "../ast.ts";
import type { Column } from "./context.ts";
import { binary, constant, fail } from "./context.ts";
import type { Lowered, Ty } from "./types.ts";
import { boolTy, isText, lowered } from "./types.ts";

export const asBoolean = (value: Lowered): Lowered =>
  value.ty.base === "string" && value.fromProperty === true
    ? {
        ...lowered(
          {
            kind: "case",
            whens: [true, false].map((result) => ({
              condition: binary("=", value.sql, constant(String(result))),
              result: constant(result),
            })),
          },
          boolTy(true),
          [value],
        ),
        ...(value.cteProperty === true ? { cteProperty: true } : {}),
      }
    : value;

const textWithBoolean = (left: Ty, right: Ty): boolean =>
  isText(left) && right.base === "boolean";

export const checkBoolean = (left: Lowered, right: Lowered) => {
  if (
    textWithBoolean(left.ty, right.ty) ||
    textWithBoolean(right.ty, left.ty)
  ) {
    fail(
      "type_mismatch",
      "Can't compare text with true or false; compare it with 'true' or 'false'.",
    );
  }
};

export const booleanSides = (
  left: Lowered,
  right: Lowered,
): readonly [Lowered, Lowered] | undefined => {
  const sides = [asBoolean(left), asBoolean(right)] as const;
  return left.ty.base !== right.ty.base &&
    !(left.fromProperty === true && right.fromProperty === true) &&
    sides.every((side) => side.ty.base === "boolean")
    ? sides
    : undefined;
};

export const besideBooleans = (value: Lowered, list: InList["list"]): Lowered =>
  !("kind" in list) &&
  list.some(
    (item) => item.kind === "constant" && typeof item.value === "boolean",
  )
    ? asBoolean(value)
    : value;

export const unionProperties = (
  columns: readonly Column[],
  members: readonly { readonly columns: readonly Column[] }[],
): readonly Column[] =>
  columns.map((column, index) => ({
    ...column,
    fromProperty: members.every(
      (member) => member.columns[index]?.fromProperty === true,
    ),
  }));
