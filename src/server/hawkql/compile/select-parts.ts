import type { Expr, Limit } from "../ast.ts";
import type { Column, RelationInfo, Scope } from "./context.ts";
import { fail } from "./context.ts";
import { printedName } from "./printed-name.ts";
import { RESERVED_NAMES } from "./schema.ts";
import type { Lowered } from "./types.ts";
import { readsTotal } from "./without-repeats.ts";

const MAX_INNER_LIMIT = 1_000_000n;
const MAX_NESTED_LIMIT = 10_000n;

const constantCount = (
  expr: Expr | undefined,
  what: string,
): Expr | undefined => {
  if (expr === undefined) {
    return undefined;
  }
  if (
    expr.kind !== "constant" ||
    typeof expr.value !== "bigint" ||
    expr.value < 0n
  ) {
    return fail("unsupported_syntax", `${what} must be a whole number.`);
  }
  if (expr.value > MAX_INNER_LIMIT) {
    return fail(
      "limit_too_large",
      `${what} can be at most ${MAX_INNER_LIMIT}.`,
    );
  }
  return expr;
};

const nestedCount = (expr: Expr | undefined): Expr | undefined => {
  if (
    expr?.kind === "constant" &&
    typeof expr.value === "bigint" &&
    (expr.value < 1n || expr.value > MAX_NESTED_LIMIT)
  ) {
    return fail(
      "limit_too_large",
      `A LIMIT inside the query must be from 1 to ${MAX_NESTED_LIMIT}.`,
    );
  }
  return expr;
};

export const checkedLimit = (
  limit: Limit | undefined,
  level: "top" | "nested" = "nested",
): Limit | undefined => {
  if (limit === undefined) {
    return undefined;
  }
  const whole = constantCount(limit.count, "LIMIT");
  const count = level === "top" ? whole : nestedCount(whole);
  const offset = constantCount(limit.offset, "OFFSET");
  return {
    ...(count === undefined ? {} : { count }),
    ...(offset === undefined ? {} : { offset }),
  };
};

const labelOf = (expr: Expr): string | undefined => {
  if (expr.kind === "alias") {
    return expr.alias;
  }
  return expr.kind === "field" ? expr.chain.at(-1) : undefined;
};

export const namesOf = (
  expr: Expr,
  { computed, property }: Lowered,
  timezone: string,
): Pick<Column, "label" | "last" | "printed"> => {
  const last = labelOf(expr);
  const path = expr.kind === "field" ? (property?.path ?? []) : [];
  return {
    ...(path.length > 1 ? { label: path.join("__"), last } : { label: last }),
    printed:
      last === undefined ||
      (computed === true && expr.kind === "field" && expr.chain.length > 1)
        ? printedName(expr, timezone)
        : undefined,
  };
};

const columnName = (column: Column): string | undefined =>
  column.label ?? column.printed?.replaceAll("%", "");

export const isNamed = (column: Column, name: string | undefined): boolean =>
  columnName(column) === name ||
  (column.last !== undefined && column.last === name);

export const outputNames = (
  columns: readonly Pick<Column, "label" | "printed">[],
): readonly string[] =>
  columns.map(
    ({ label, printed }, index) => printed ?? label ?? `column_${index + 1}`,
  );

export const checkAlias = (scope: Scope, alias: string) => {
  if (RESERVED_NAMES.has(alias.toLowerCase())) {
    fail("reserved_alias", `${alias} is reserved and can't be an alias.`);
  }
  if (scope.aliases.has(alias)) {
    fail("duplicate_alias", `Cannot redefine an alias with the name: ${alias}`);
  }
};

export const starColumns = (
  scope: Scope,
  table: string | undefined,
): Expr[] => {
  const relations =
    table === undefined
      ? scope.relations
      : scope.relations.filter((relation) => relation.name === table);
  if (relations.length === 0) {
    return fail(
      "unknown_table",
      table === undefined
        ? "SELECT * needs a FROM."
        : `Unknown table ${table} in ${table}.*.`,
    );
  }
  return relations.flatMap((relation) => {
    const names =
      relation.events === undefined
        ? relation.columns.flatMap((column, index) =>
            column.star === false
              ? []
              : [
                  columnName(column) ??
                    fail(
                      "unsupported_syntax",
                      `SELECT * can't name column ${index + 1} of this subquery; give it an alias with AS.`,
                    ),
                ],
          )
        : [...relation.events.values()]
            .filter((column) => column.star)
            .map((column) => column.name);
    const qualified =
      relation.name !== "" &&
      (table !== undefined || scope.relations.length > 1);
    return names.map((name): Expr => ({
      kind: "field",
      chain: qualified ? [relation.name, name] : [name],
    }));
  });
};

export type UnnamedColumn = Omit<Column, "internal" | "fromTotal">;

export const outputColumns = (
  prefix: string,
  unnamed: readonly UnnamedColumn[],
  from: {
    readonly total: boolean;
    readonly relations: readonly RelationInfo[];
    readonly values: readonly (Lowered | undefined)[];
  },
): readonly Column[] => {
  const fromTotal = from.total || readsTotal(from.relations, from.values);
  const columns: Column[] = [];
  for (const [index, column] of unnamed.entries()) {
    columns.push({ internal: `${prefix}${index}`, ...column, fromTotal });
  }
  return columns;
};

export const noAggregate = (value: Lowered, clause: string) => {
  if (value.aggregate || value.window) {
    fail(
      "syntax_error",
      `${clause} can't use aggregate or window functions; use HAVING or a subquery.`,
    );
  }
};
