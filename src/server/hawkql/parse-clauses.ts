import type { Expr, GroupBy, Limit, LimitBy, OrderExpr } from "./ast.ts";
import type { Cursor } from "./cursor.ts";
import { parseExprNoAlias } from "./parse-expr.ts";
import { parseOrderList } from "./parse-window.ts";

export const groupBy = (cursor: Cursor): GroupBy | undefined => {
  if (!cursor.acceptWord("GROUP")) {
    return undefined;
  }
  cursor.expectWord("BY");
  for (const word of ["ALL", "CUBE", "ROLLUP"]) {
    if (cursor.isWord(word)) {
      cursor.unsupported(`GROUP BY ${word}`);
    }
  }
  if (cursor.isWord("GROUPING") && cursor.isWord("SETS", 1)) {
    cursor.next();
    cursor.next();
    cursor.expectOp("(");
    const sets: Expr[][] = [];
    do {
      cursor.expectOp("(");
      const set: Expr[] = [];
      while (!cursor.isOp(")")) {
        set.push(parseExprNoAlias(cursor));
        if (!cursor.acceptOp(",")) {
          break;
        }
      }
      cursor.expectOp(")");
      sets.push(set);
    } while (cursor.acceptOp(","));
    cursor.expectOp(")");
    return { kind: "groupingSets", sets };
  }
  const exprs: Expr[] = [];
  do {
    exprs.push(parseExprNoAlias(cursor));
  } while (cursor.acceptOp(","));
  if (cursor.isWord("WITH")) {
    cursor.unsupported(`GROUP BY … WITH ${cursor.peek(1).upper}`);
  }
  return { kind: "exprs", exprs };
};

export const orderBy = (cursor: Cursor): OrderExpr[] => {
  if (!cursor.acceptWord("ORDER")) {
    return [];
  }
  cursor.expectWord("BY");
  return parseOrderList(cursor, parseExprNoAlias);
};

const limitClause = (cursor: Cursor): Limit | undefined => {
  if (cursor.acceptWord("OFFSET")) {
    return { offset: parseExprNoAlias(cursor) };
  }
  if (!cursor.acceptWord("LIMIT")) {
    return undefined;
  }
  const count = parseExprNoAlias(cursor);
  if (cursor.isOp("%") || cursor.isWord("PERCENT")) {
    cursor.unsupported("LIMIT … PERCENT");
  }
  if (cursor.isOp(",")) {
    cursor.unsupported(
      "LIMIT a, b (HogQL and SQL read it differently); use LIMIT n OFFSET m",
    );
  }
  if (cursor.isWord("WITH") && cursor.isWord("TIES", 1)) {
    cursor.unsupported("LIMIT … WITH TIES");
  }
  return cursor.acceptWord("OFFSET")
    ? { count, offset: parseExprNoAlias(cursor) }
    : { count };
};

export const limit = (cursor: Cursor): Limit | undefined => {
  const clause = limitClause(cursor);
  if (clause !== undefined && cursor.isWord("BY")) {
    cursor.unsupported("LIMIT … BY here");
  }
  return clause;
};

export const selectLimits = (
  cursor: Cursor,
): { readonly limit?: Limit; readonly limitBy?: LimitBy } => {
  const first = limitClause(cursor);
  if (first?.count === undefined || !cursor.acceptWord("BY")) {
    return first === undefined ? {} : { limit: first };
  }
  const keys: Expr[] = [];
  do {
    keys.push(parseExprNoAlias(cursor));
  } while (cursor.acceptOp(","));
  const limitBy = { limit: first, keys };
  const rest = limit(cursor);
  return rest === undefined ? { limitBy } : { limitBy, limit: rest };
};
