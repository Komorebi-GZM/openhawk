import { height } from "./ast-walk.ts";
import type {
  Cte,
  Expr,
  Limit,
  OrderExpr,
  Select,
  SelectQuery,
} from "./ast.ts";
import type { Cursor } from "./cursor.ts";
import {
  aliasOf,
  IMPLICIT_ALIAS_KEYWORDS,
  isName,
  KEYWORDS,
  NON_IDENTIFIERS,
  makeCursor,
  nameOf,
} from "./cursor.ts";
import { tokenize } from "./lexer.ts";
import { groupBy, limit, orderBy, selectLimits } from "./parse-clauses.ts";
import { parseExpr, parseExprNoAlias } from "./parse-expr.ts";
import { fromClause } from "./parse-from.ts";
import type { QueryValues } from "./values.ts";
import { checkFilledLength } from "./values.ts";

const UNSUPPORTED_CLAUSES: ReadonlyMap<string, string> = new Map([
  ["ARRAY", "ARRAY JOIN"],
  ["PREWHERE", "PREWHERE"],
  ["SAMPLE", "SAMPLE"],
  ["WINDOW", "named WINDOW clauses"],
  ["SETTINGS", "SETTINGS"],
  ["FINAL", "FINAL"],
  ["USING", "USING"],
  ["TOP", "TOP"],
  ["INTERPOLATE", "INTERPOLATE"],
]);

const rejectUnsupportedClause = (cursor: Cursor): void => {
  const token = cursor.peek();
  const what =
    token.kind === "word" ? UNSUPPORTED_CLAUSES.get(token.upper) : undefined;
  if (what !== undefined) {
    cursor.unsupported(what);
  }
};

const ctes = (cursor: Cursor): Cte[] => {
  if (!cursor.acceptWord("WITH")) {
    return [];
  }
  if (cursor.isWord("RECURSIVE")) {
    cursor.unsupported("WITH RECURSIVE");
  }
  const list: Cte[] = [];
  do {
    const token = cursor.peek();
    if (
      !(token.kind === "word" || token.kind === "qident") ||
      !cursor.isWord("AS", 1)
    ) {
      cursor.unsupported(
        "expression CTEs (WITH expr AS name); use WITH name AS (SELECT …)",
      );
    }
    const name = nameOf(cursor, "a CTE name");
    cursor.expectWord("AS");
    if (cursor.isWord("MATERIALIZED") || cursor.isWord("NOT")) {
      cursor.unsupported("MATERIALIZED CTEs");
    }
    cursor.expectOp("(");
    const query = cursor.selectSet();
    cursor.expectOp(")");
    list.push({ name, query, position: token.position });
  } while (cursor.acceptOp(",") && !cursor.isWord("SELECT"));
  return list;
};

const isImplicitAlias = (cursor: Cursor): boolean => {
  const token = cursor.peek();
  return (
    token.kind === "qident" ||
    (token.kind === "word" &&
      !NON_IDENTIFIERS.has(token.upper) &&
      (!KEYWORDS.has(token.upper) ||
        IMPLICIT_ALIAS_KEYWORDS.has(token.upper)) &&
      !cursor.isOp("(", 1))
  );
};

const CLAUSE_STARTS = new Set([
  "FROM",
  "WHERE",
  "PREWHERE",
  "GROUP",
  "HAVING",
  "QUALIFY",
  "WINDOW",
  "ORDER",
  "LIMIT",
  "OFFSET",
  "UNION",
  "SETTINGS",
]);

const selectColumn = (cursor: Cursor): Expr => {
  if (isName(cursor.peek()) && cursor.isOp(":", 1)) {
    const { position } = cursor.peek();
    const alias = aliasOf(cursor, "an alias");
    cursor.next();
    return { kind: "alias", expr: parseExpr(cursor), alias, position };
  }
  const expr = parseExpr(cursor);
  if (!isImplicitAlias(cursor)) {
    return expr;
  }
  const { position } = cursor.peek();
  return { kind: "alias", expr, alias: aliasOf(cursor, "an alias"), position };
};

const selectColumns = (cursor: Cursor): Expr[] => {
  const columns: Expr[] = [];
  do {
    const token = cursor.peek();
    if (token.kind === "word" && CLAUSE_STARTS.has(token.upper)) {
      break;
    }
    columns.push(selectColumn(cursor));
  } while (cursor.acceptOp(","));
  if (columns.length === 0) {
    cursor.fail("syntax_error", "SELECT needs at least one column.");
  }
  return columns;
};

const selectStmt = (cursor: Cursor, withList: Cte[]): Select => {
  const { position } = cursor.expectWord("SELECT");
  const distinct = cursor.acceptWord("DISTINCT");
  if (distinct && cursor.isWord("ON")) {
    cursor.unsupported("DISTINCT ON");
  }
  rejectUnsupportedClause(cursor);
  const columns = selectColumns(cursor);
  const from = cursor.acceptWord("FROM") ? fromClause(cursor) : undefined;
  rejectUnsupportedClause(cursor);
  const where = cursor.acceptWord("WHERE")
    ? parseExprNoAlias(cursor)
    : undefined;
  const group = groupBy(cursor);
  const having = cursor.acceptWord("HAVING")
    ? parseExprNoAlias(cursor)
    : undefined;
  const qualify = cursor.acceptWord("QUALIFY")
    ? parseExprNoAlias(cursor)
    : undefined;
  rejectUnsupportedClause(cursor);
  const order = orderBy(cursor);
  const limits = selectLimits(cursor);
  rejectUnsupportedClause(cursor);
  return {
    kind: "select",
    ctes: withList,
    distinct,
    columns,
    orderBy: order,
    position,
    ...(from === undefined ? {} : { from }),
    ...(where === undefined ? {} : { where }),
    ...(group === undefined ? {} : { groupBy: group }),
    ...(having === undefined ? {} : { having }),
    ...(qualify === undefined ? {} : { qualify }),
    ...limits,
  };
};

const withCtes = (
  cursor: Cursor,
  query: SelectQuery,
  withList: Cte[],
): SelectQuery => {
  if (withList.length === 0) {
    return query;
  }
  if (query.kind === "unionAll") {
    const [head, ...rest] = query.selects;
    if (head === undefined) {
      return query;
    }
    return { ...query, selects: [withCtes(cursor, head, withList), ...rest] };
  }
  if (query.ctes.length > 0) {
    return cursor.unsupported("nested WITH lists");
  }
  return { ...query, ctes: withList };
};

const PARENTHESIZED = new WeakSet<SelectQuery>();

const member = (cursor: Cursor): SelectQuery => {
  cursor.enter();
  const withList = ctes(cursor);
  let query: SelectQuery;
  if (cursor.acceptOp("(")) {
    query = withCtes(cursor, cursor.selectSet(), withList);
    cursor.expectOp(")");
    PARENTHESIZED.add(query);
  } else {
    query = selectStmt(cursor, withList);
  }
  cursor.leave();
  return query;
};

const setOperator = (cursor: Cursor): boolean => {
  if (cursor.isWord("UNION") && cursor.isWord("ALL", 1)) {
    cursor.next();
    cursor.next();
    if (cursor.isWord("BY")) {
      cursor.unsupported("UNION ALL BY NAME");
    }
    return true;
  }
  for (const word of ["UNION", "EXCEPT", "INTERSECT"]) {
    if (cursor.isWord(word)) {
      cursor.unsupported(
        `${word}${word === "UNION" ? " without ALL" : ""}; only UNION ALL is supported`,
      );
    }
  }
  return false;
};

const mergeTail = (
  cursor: Cursor,
  inner: Select,
  order: OrderExpr[],
  lim: Limit | undefined,
): Select => {
  const clash =
    (order.length > 0 && inner.limitBy !== undefined) ||
    (order.length > 0 && inner.orderBy.length > 0) ||
    (lim?.count !== undefined && inner.limit?.count !== undefined) ||
    (lim?.offset !== undefined && inner.limit?.offset !== undefined);
  if (clash) {
    return cursor.unsupported(
      "the same ORDER BY/LIMIT/OFFSET both inside and outside parentheses",
    );
  }
  const count = lim?.count ?? inner.limit?.count;
  const offset = lim?.offset ?? inner.limit?.offset;
  const merged: Limit | undefined =
    count === undefined && offset === undefined
      ? undefined
      : {
          ...(count === undefined ? {} : { count }),
          ...(offset === undefined ? {} : { offset }),
        };
  const { limit: _previous, ...rest } = inner;
  return {
    ...rest,
    orderBy: order.length > 0 ? order : inner.orderBy,
    ...(merged === undefined ? {} : { limit: merged }),
  };
};

const selectSet = (cursor: Cursor): SelectQuery => {
  const first = member(cursor);
  const selects: SelectQuery[] = [first];
  while (setOperator(cursor)) {
    selects.push(member(cursor));
  }
  const order = orderBy(cursor);
  const lim = limit(cursor);
  if (selects.length === 1 && order.length === 0 && lim === undefined) {
    return first;
  }
  if (selects.length === 1 && first.kind === "select") {
    return mergeTail(cursor, first, order, lim);
  }
  const last = selects.at(-1);
  const tailed = order.length > 0 || lim !== undefined;
  const onLast =
    selects.length > 1 &&
    tailed &&
    last?.kind === "select" &&
    !PARENTHESIZED.has(last);
  if (selects.length > 1 && !onLast && order.length > 0) {
    return cursor.unsupported(
      "ORDER BY after a parenthesized UNION ALL member; wrap the UNION in SELECT * FROM (…) ORDER BY",
    );
  }
  if (onLast) {
    selects[selects.length - 1] = mergeTail(cursor, last, order, lim);
  }
  return {
    kind: "unionAll",
    ctes: [],
    selects,
    orderBy: onLast ? [] : order,
    ...(onLast || lim === undefined ? {} : { limit: lim }),
  };
};

const MAX_AST_HEIGHT = 128;

export const parse = (text: string, values: QueryValues = {}): SelectQuery => {
  const tokens = tokenize(text);
  checkFilledLength(text, tokens, values);
  const cursor = makeCursor(tokens, values);
  cursor.selectSet = () => selectSet(cursor);
  if (cursor.peek().kind === "eof") {
    cursor.fail("empty_query", "The query is empty.");
  }
  const query = selectSet(cursor);
  if (height(query) > MAX_AST_HEIGHT) {
    cursor.fail(
      "too_complex",
      `The query is too deeply built (over ${MAX_AST_HEIGHT} levels); split long chains or use IN (…).`,
      cursor.peek(),
    );
  }
  cursor.acceptOp(";");
  if (cursor.peek().kind !== "eof") {
    cursor.fail(
      cursor.isOp(";") || cursor.isWord("SELECT")
        ? "one_statement"
        : "syntax_error",
      cursor.isOp(";") || cursor.isWord("SELECT")
        ? "Send one statement at a time."
        : `Unexpected '${cursor.peek().text}'.`,
    );
  }
  return query;
};

export const parseExpression = (text: string): Expr => {
  const cursor = makeCursor(tokenize(text));
  cursor.selectSet = () => selectSet(cursor);
  if (cursor.peek().kind === "eof") {
    cursor.fail("empty_query", "The expression is empty.");
  }
  const expr = parseExpr(cursor);
  if (height(expr) > MAX_AST_HEIGHT) {
    cursor.fail(
      "too_complex",
      `The expression is over ${MAX_AST_HEIGHT} levels deep.`,
    );
  }
  if (cursor.peek().kind !== "eof") {
    cursor.fail("syntax_error", `Unexpected '${cursor.peek().text}'.`);
  }
  return expr;
};
