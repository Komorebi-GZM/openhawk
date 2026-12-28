import { Predicate } from "effect";

const field = (node: unknown, ...path: readonly string[]): unknown => {
  let value = node;
  for (const key of path) {
    value = Predicate.isObject(value) ? Reflect.get(value, key) : undefined;
  }
  return value;
};

const items = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : [];

const childrenOf = (node: unknown): readonly unknown[] =>
  Predicate.isObject(node) ? Object.values(node) : items(node);

interface Select {
  readonly from: unknown;
  readonly where: unknown;
}

interface Dialect {
  readonly select: (node: unknown) => Select | undefined;
  readonly table: (node: unknown) => string | undefined;
  readonly renamed: (node: unknown) => boolean;
  readonly terms: (where: unknown) => readonly unknown[] | undefined;
  readonly project: (term: unknown) => number | undefined;
}

export const POSTGRES_TREE: Dialect = {
  select: (node) =>
    Array.isArray(field(node, "fromClause"))
      ? { from: field(node, "fromClause"), where: field(node, "whereClause") }
      : undefined,
  table: (node) => {
    const name = field(node, "RangeVar", "relname");
    return typeof name === "string" ? name : undefined;
  },
  renamed: (node) =>
    items(field(node, "RangeVar", "alias", "colnames")).length > 0,
  terms: (where) =>
    field(where, "BoolExpr", "boolop") === "AND_EXPR"
      ? items(field(where, "BoolExpr", "args"))
      : undefined,
  project: (term) => {
    const compared = field(term, "A_Expr");
    const column = items(field(compared, "lexpr", "ColumnRef", "fields"));
    const value = field(compared, "rexpr", "A_Const", "ival", "ival");
    return field(compared, "kind") === "AEXPR_OP" &&
      field(items(field(compared, "name"))[0], "String", "sval") === "=" &&
      column.length === 1 &&
      field(column[0], "String", "sval") === "project_id" &&
      typeof value === "number"
      ? value
      : undefined;
  },
};

export const DUCKDB_TREE: Dialect = {
  select: (node) =>
    field(node, "type") === "SELECT_NODE"
      ? { from: field(node, "from_table"), where: field(node, "where_clause") }
      : undefined,
  table: (node) => {
    const name = field(node, "table_name");
    return field(node, "type") === "BASE_TABLE" && typeof name === "string"
      ? name
      : undefined;
  },
  renamed: (node) => items(field(node, "column_name_alias")).length > 0,
  terms: (where) =>
    field(where, "type") === "CONJUNCTION_AND"
      ? items(field(where, "children"))
      : undefined,
  project: (term) => {
    const column = items(field(term, "left", "column_names"));
    return field(term, "type") === "COMPARE_EQUAL" &&
      column.length === 1 &&
      column[0] === "project_id" &&
      field(term, "right", "literal", "kind") === "INTEGER"
      ? Number(field(term, "right", "literal", "text"))
      : undefined;
  },
};

export const storedScans = (
  dialect: Dialect,
  tree: unknown,
  stored: readonly string[],
) => {
  const scans: { readonly table: string; readonly project?: number }[] = [];
  const tablesIn = (
    node: unknown,
  ): readonly { readonly table: string; readonly renamed: boolean }[] => {
    const table = dialect.table(node);
    if (table !== undefined) {
      return [{ table, renamed: dialect.renamed(node) }];
    }
    return dialect.select(node) === undefined
      ? childrenOf(node).flatMap((child) => tablesIn(child))
      : [];
  };
  const termsOf = (where: unknown): readonly unknown[] =>
    dialect.terms(where)?.flatMap((term) => termsOf(term)) ?? [where];
  const visit = (node: unknown): void => {
    const select = dialect.select(node);
    if (select !== undefined) {
      const tables = tablesIn(select.from);
      const project = termsOf(select.where)
        .map((term) => dialect.project(term))
        .find((value) => value !== undefined);
      for (const { table, renamed } of tables) {
        if (stored.includes(table)) {
          scans.push(
            tables.length === 1 && !renamed && project !== undefined
              ? { table, project }
              : { table },
          );
        }
      }
    }
    for (const child of childrenOf(node)) {
      visit(child);
    }
  };
  visit(tree);
  return scans;
};
