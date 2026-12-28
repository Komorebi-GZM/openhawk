import { countsEveryRow, wholeNumber } from "./ast-walk.ts";
import type {
  Binary,
  Call,
  Case,
  Cast,
  ConstantValue,
  Cte,
  Expr,
  InList,
  OrderExpr,
  Relation,
  Select,
  SelectQuery,
  WindowFrameBound,
  WindowSpec,
} from "./ast.ts";
import { SCOPE } from "./ast.ts";
import { internal, withinBytes } from "./errors.ts";
import { limitSql } from "./limit-sql.ts";
import { constantLiteral, identifier, intervalLiteral } from "./literal.ts";
import { BINARY_SQL, logicalSql } from "./logical-sql.ts";
import { withSeparateNames } from "./separate-names.ts";
import { whereSql } from "./where-sql.ts";

export type Spelling = string | ((args: readonly string[]) => string);

export interface Engine {
  readonly functions: ReadonlyMap<string, Spelling>;
  readonly types: ReadonlySet<string>;
  readonly tables: { readonly events: string; readonly identityBuilds: string };
  readonly maxRows?: bigint;
  readonly maxSqlBytes: number;
  readonly maxScopedBytes: number;
  readonly accepts: (sql: string) => boolean;
  readonly check?: (
    sql: string,
    scopes: readonly string[],
  ) => string | undefined;
  readonly omitConstantAggregateOrder?: boolean;
  readonly groupsOrderColumns?: boolean;
  readonly readsEarly?: boolean;
  readonly plainWhere?: boolean;
  readonly namesLeaveOutCasts?: boolean;
  readonly filtersBelowAggregates?: boolean;
  readonly rightOperand?: (expr: Binary, value: string) => string;
  readonly timestampLiteral?: (value: string) => string;
  readonly literal?: (value: ConstantValue, printed: string) => string;
  readonly replace?: (expr: Expr, print: Printers["expr"]) => string | null;
}

const list = (items: readonly string[]): string => items.join(", ");

const spelling = (engine: Engine, name: string, params?: unknown): Spelling => {
  const spelled = engine.functions.get(name);
  if (spelled === undefined || params !== undefined) {
    throw internal("refusing to print a function");
  }
  return spelled;
};

export const spell = (
  engine: Engine,
  name: string,
  args: readonly string[],
): string => {
  const spelled = spelling(engine, name);
  return typeof spelled === "string"
    ? `${spelled}(${list(args)})`
    : spelled(args);
};

const frameBound = (
  bound: WindowFrameBound,
  print: (node: Expr) => string,
): string => {
  if (bound.kind === "unboundedPreceding") {
    return "UNBOUNDED PRECEDING";
  }
  if (bound.kind === "unboundedFollowing") {
    return "UNBOUNDED FOLLOWING";
  }
  if (bound.kind === "currentRow") {
    return "CURRENT ROW";
  }
  if (bound.offset === undefined) {
    throw internal("frame bound without an offset");
  }
  return `${print(bound.offset)} ${bound.kind === "preceding" ? "PRECEDING" : "FOLLOWING"}`;
};

const order = (
  items: readonly OrderExpr[],
  print: (node: Expr) => string,
): string =>
  list(
    items.map((item) => {
      const nulls =
        item.nulls === undefined ? "" : ` NULLS ${item.nulls.toUpperCase()}`;
      return `${print(item.expr)} ${item.direction.toUpperCase()}${nulls}`;
    }),
  );

const windowSql = (spec: WindowSpec, print: (node: Expr) => string): string => {
  const parts: string[] = [];
  if (spec.partitionBy.length > 0) {
    parts.push(
      `PARTITION BY ${list(spec.partitionBy.map((item) => print(item)))}`,
    );
  }
  if (spec.orderBy.length > 0) {
    parts.push(`ORDER BY ${order(spec.orderBy, print)}`);
  }
  if (spec.frame !== undefined) {
    const { unit, start, end } = spec.frame;
    const head = unit.toUpperCase();
    parts.push(
      end === undefined
        ? `${head} ${frameBound(start, print)}`
        : `${head} BETWEEN ${frameBound(start, print)} AND ${frameBound(end, print)}`,
    );
  }
  return `OVER (${parts.join(" ")})`;
};

export interface Printers {
  readonly engine: Engine;
  readonly expr: (node: Expr) => string;
  readonly query: (node: SelectQuery) => string;
}

const inSql = (expr: InList, print: Printers): string => {
  const target = expr.list;
  const items =
    "kind" in target
      ? print.query(target)
      : list(target.map((item) => print.expr(item)));
  return `(${print.expr(expr.expr)} ${expr.negated ? "NOT " : ""}IN (${items}))`;
};

const caseSql = (expr: Case, print: (node: Expr) => string): string => {
  const subject = expr.subject === undefined ? "" : ` ${print(expr.subject)}`;
  const whens = expr.whens
    .map(
      ({ condition, result }) =>
        ` WHEN ${print(condition)} THEN ${print(result)}`,
    )
    .join("");
  const otherwise =
    expr.otherwise === undefined ? "" : ` ELSE ${print(expr.otherwise)}`;
  return `(CASE${subject}${whens}${otherwise} END)`;
};

const castSql = (expr: Cast, print: Printers): string => {
  if (expr.tryCast) {
    throw internal("TRY_CAST must be lowered before printing");
  }
  if (!print.engine.types.has(expr.type)) {
    throw internal("refusing to print a cast");
  }
  if (
    expr.type === "TIMESTAMP" &&
    expr.expr.kind === "constant" &&
    typeof expr.expr.value === "string" &&
    print.engine.timestampLiteral !== undefined
  ) {
    return print.engine.timestampLiteral(expr.expr.value);
  }
  return `CAST(${print.expr(expr.expr)} AS ${expr.type})`;
};

const callSql = (expr: Call, print: Printers): string => {
  const spelled = spelling(print.engine, expr.name, expr.params);
  const values = () => expr.args.map((item) => print.expr(item));
  if (typeof spelled !== "string") {
    if (
      expr.distinct ||
      expr.over !== undefined ||
      expr.filter !== undefined ||
      (expr.orderBy?.length ?? 0) > 0
    ) {
      throw internal("refusing to print a function's modifiers");
    }
    return withinBytes(spelled(values()), print.engine.maxSqlBytes);
  }
  const args =
    expr.name === "count" && !expr.distinct && countsEveryRow(expr.args[0])
      ? "*"
      : list(values());
  const over =
    expr.over === undefined ? "" : ` ${windowSql(expr.over, print.expr)}`;
  const keys =
    print.engine.omitConstantAggregateOrder === true
      ? expr.orderBy?.filter((key) => key.expr.kind !== "constant")
      : expr.orderBy;
  const within =
    keys === undefined || keys.length === 0
      ? ""
      : ` ORDER BY ${order(keys, print.expr)}`;
  return `${spelled}(${expr.distinct ? "DISTINCT " : ""}${args}${within})${expr.filter === undefined ? "" : ` FILTER (WHERE ${print.expr(expr.filter)})`}${over}`;
};

const exprSql = (expr: Expr, print: Printers): string => {
  switch (expr.kind) {
    case "constant": {
      const printed = constantLiteral(expr.value);
      return print.engine.literal?.(expr.value, printed) ?? printed;
    }
    case "columnRef": {
      return expr.relation === undefined
        ? identifier(expr.name)
        : `${identifier(expr.relation)}.${identifier(expr.name)}`;
    }
    case "binary": {
      const left = print.expr(expr.left);
      const right = print.expr(expr.right);
      const operand = print.engine.rightOperand?.(expr, right) ?? right;
      return `(${left} ${BINARY_SQL[expr.op] ?? expr.op} ${operand})`;
    }
    case "logical": {
      return logicalSql(
        expr.op,
        expr.exprs.map((item) => print.expr(item)),
      );
    }
    case "not": {
      return `(NOT ${print.expr(expr.expr)})`;
    }
    case "negate": {
      return `(- ${print.expr(expr.expr)})`;
    }
    case "isNull": {
      return `(${print.expr(expr.expr)} IS ${expr.negated ? "NOT " : ""}NULL)`;
    }
    case "between": {
      return `(${print.expr(expr.expr)} ${expr.negated ? "NOT " : ""}BETWEEN ${print.expr(expr.low)} AND ${print.expr(expr.high)})`;
    }
    case "in": {
      return inSql(expr, print);
    }
    case "case": {
      return caseSql(expr, print.expr);
    }
    case "cast": {
      return castSql(expr, print);
    }
    case "interval": {
      return intervalLiteral(expr.value, expr.unit);
    }
    case "index": {
      return `(${expr.expr.kind === "call" ? `(${print.expr(expr.expr)})` : print.expr(expr.expr)}[${print.expr(expr.index)}])`;
    }
    case "subquery": {
      return `(${print.query(expr.query)})`;
    }
    case "alias": {
      return `${print.expr(expr.expr)} AS ${identifier(expr.alias)}`;
    }
    case "hidden": {
      return `${print.expr(expr.expr)} AS ${identifier(expr.name)}`;
    }
    case "call": {
      return callSql(expr, print);
    }
    case "field":
    case "placeholder":
    case "star":
    case "tuple":
    case "array": {
      throw internal(`unresolved ${expr.kind} reached the printer`);
    }
    default: {
      throw internal("unknown expression node");
    }
  }
};

const printed = (node: Expr, print: Printers): string =>
  print.engine.replace?.(node, print.expr) ?? exprSql(node, print);

// Not a lake table name: without the reader's CTE the statement can't run.
export const SCOPED_EVENTS = "openhawk_scoped_events";
const SCOPE_SOURCE = /^openhawk_scoped_events_[1-9]\d{0,5}$/u;

const relationSql = (relation: Relation, print: Printers): string => {
  switch (relation.kind) {
    case "scoped": {
      if (
        relation.scope !== SCOPE ||
        !Number.isSafeInteger(relation.projectId) ||
        relation.projectId <= 0 ||
        (relation.source !== undefined && !SCOPE_SOURCE.test(relation.source))
      ) {
        throw internal("refusing a relation without a project scope");
      }
      return `${identifier(relation.source ?? SCOPED_EVENTS)} AS ${identifier(relation.alias)}`;
    }
    case "cteRef": {
      return `${identifier(relation.name)} AS ${identifier(relation.alias)}`;
    }
    case "subqueryRelation": {
      if (relation.alias === undefined) {
        throw internal("a derived table needs a generated alias");
      }
      return `(${print.query(relation.query)}) AS ${identifier(relation.alias)}`;
    }
    case "join": {
      const left = relationSql(relation.left, print);
      const right = relationSql(relation.right, print);
      if (relation.join === "cross") {
        return `${left} CROSS JOIN ${right}`;
      }
      if (relation.on === undefined) {
        throw internal("a join without ON");
      }
      return `${left} ${relation.join === "left" ? "LEFT JOIN" : "INNER JOIN"} ${right} ON ${print.expr(relation.on)}`;
    }
    case "table": {
      throw internal("an unscoped table reached the printer");
    }
    default: {
      throw internal("unknown relation node");
    }
  }
};

const withSql = (ctes: readonly Cte[], print: Printers): string =>
  ctes.length === 0
    ? ""
    : `WITH ${list(ctes.map((cte) => `${identifier(cte.name)} AS (${print.query(cte.query)})`))} `;

const selectSql = (select: Select, top: boolean, outer: Printers): string => {
  const print = withSeparateNames(select, outer, printed);
  const parts = [
    `SELECT ${select.distinct ? "DISTINCT " : ""}${list(select.columns.map((item) => print.expr(item)))}`,
  ];
  if (select.from !== undefined) {
    parts.push(`FROM ${relationSql(select.from, outer)}`);
  }
  if (select.where !== undefined) {
    parts.push(`WHERE ${whereSql(select.where, outer)}`);
  }
  if (select.groupBy?.kind === "exprs") {
    parts.push(
      `GROUP BY ${list(select.groupBy.exprs.map((item) => String(wholeNumber(item) ?? print.expr(item))))}`,
    );
  } else if (select.groupBy?.kind === "groupingSets") {
    parts.push(
      `GROUP BY GROUPING SETS (${list(select.groupBy.sets.map((set) => `(${list(set.map((item) => print.expr(item)))})`))})`,
    );
  }
  if (select.having !== undefined) {
    parts.push(`HAVING ${print.expr(select.having)}`);
  }
  if (select.qualify !== undefined) {
    throw internal("QUALIFY must be lowered before printing");
  }
  if (select.limitBy !== undefined) {
    throw internal("LIMIT BY must be lowered before printing");
  }
  const orderBy = select.orderBy.filter(
    ({ expr }) => expr.kind !== "constant" && wholeNumber(expr) === undefined,
  );
  if (orderBy.length > 0) {
    parts.push(`ORDER BY ${order(orderBy, print.expr)}`);
  }
  return `${withSql(select.ctes, print)}${parts.join(" ")}${limitSql(select.limit, top)}`;
};

const printAny = (
  query: SelectQuery,
  top: boolean,
  print: Printers,
): string => {
  if (query.kind === "select") {
    return selectSql(query, top, print);
  }
  const members = query.selects.map((member) => `(${print.query(member)})`);
  const orderBy =
    query.orderBy.length > 0
      ? ` ORDER BY ${order(query.orderBy, print.expr)}`
      : "";
  return `${withSql(query.ctes, print)}${members.join(" UNION ALL ")}${orderBy}${limitSql(query.limit, top)}`;
};

const printers = (engine: Engine): Printers => {
  const texts = new Map<Expr | SelectQuery, string>();
  const once = <Item extends Expr | SelectQuery>(
    item: Item,
    sql: (item: Item) => string,
  ): string => {
    const text = texts.get(item) ?? sql(item);
    texts.set(item, text);
    return text;
  };
  const print: Printers = {
    engine,
    expr: (node) => once(node, (item) => printed(item, print)),
    query: (query) => once(query, (item) => printAny(item, false, print)),
  };
  return print;
};

export const printExpr = (expr: Expr, engine: Engine): string =>
  printers(engine).expr(expr);

export const printQuery = (query: SelectQuery, engine: Engine): string =>
  printAny(query, true, printers(engine));
