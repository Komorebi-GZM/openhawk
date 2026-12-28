import type { Expr } from "../ast.ts";
import { READ_ONCE } from "../early-read.ts";
import { tooComplex } from "../errors.ts";
import { printExpr } from "../printer.ts";
import type { CompileState, RelationInfo } from "./context.ts";
import { call, coalesce, constant } from "./context.ts";
import { textToFloat } from "./conversions.ts";
import { MOST_ONCE } from "./expanded.ts";
import { asBoolean } from "./property-booleans.ts";
import { COMPUTED_TEXT_COLUMNS } from "./schema.ts";
import { timeOfAnyText } from "./text-dates.ts";
import type { Lowered } from "./types.ts";
import { inAnyYear, lowered, ty } from "./types.ts";

const computedColumn = (
  state: CompileState,
  relation: RelationInfo,
  name: string,
): Expr => {
  state.physical.add(name);
  return { kind: "columnRef", relation: relation.alias, name };
};

const dateOf = ({ dates, env }: CompileState, text: Expr): Expr => {
  const key = printExpr(text, env.engine);
  const known = dates.get(key);
  if (known !== undefined) {
    return known;
  }
  if (dates.size >= MOST_ONCE) {
    return tooComplex();
  }
  const date = call(READ_ONCE, timeOfAnyText(env.timezone, text));
  dates.set(key, date);
  return date;
};

const typed = (state: CompileState, read: Lowered, name: string): Lowered => {
  switch (state.env.layout.propertyTypes.get(name)) {
    case "Numeric": {
      return {
        ...read,
        sql: textToFloat(read.sql),
        ty: ty("float", true),
        stored: read,
      };
    }
    case "Boolean": {
      const { sql, ty: type } = asBoolean(read);
      return { ...read, sql, ty: type, stored: read };
    }
    case "DateTime": {
      return {
        ...read,
        sql: dateOf(state, read.sql),
        ty: inAnyYear(ty("datetime", true)),
        stored: read,
      };
    }
    case "String":
    case undefined:
    default: {
      return read;
    }
  }
};

export const readProperty = (
  state: CompileState,
  relation: RelationInfo,
  source: Expr,
  path: readonly string[],
  sent: boolean,
): Lowered => {
  const json = call("json_text", source, ...path.map((key) => constant(key)));
  const [key] = path;
  const computed =
    path.length === 1 && key !== undefined
      ? COMPUTED_TEXT_COLUMNS.get(key)
      : undefined;
  const read: Lowered = {
    ...lowered(
      computed === undefined
        ? json
        : coalesce(computedColumn(state, relation, computed), json),
      ty("string", true),
    ),
    property: { source, path },
    fromProperty: true,
  };
  return sent && path.length === 1 && key !== undefined
    ? typed(state, read, key)
    : read;
};
