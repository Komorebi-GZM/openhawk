import type { Expr, OrderExpr, WindowFrameBound, WindowSpec } from "./ast.ts";
import type { Cursor } from "./cursor.ts";

type ParseExpr = (cursor: Cursor) => Expr;

export const parseOrderList = (
  cursor: Cursor,
  parseExpr: ParseExpr,
): OrderExpr[] => {
  const items: OrderExpr[] = [];
  do {
    const expr = parseExpr(cursor);
    let direction: "asc" | "desc" = "asc";
    if (cursor.acceptWord("DESC") || cursor.acceptWord("DESCENDING")) {
      direction = "desc";
    } else if (!cursor.acceptWord("ASC")) {
      cursor.acceptWord("ASCENDING");
    }
    let nulls: "first" | "last" | undefined;
    if (cursor.acceptWord("NULLS")) {
      if (cursor.acceptWord("FIRST")) {
        nulls = "first";
      } else {
        cursor.expectWord("LAST");
        nulls = "last";
      }
    }
    if (cursor.isWord("COLLATE") || cursor.isWord("WITH")) {
      cursor.unsupported(`ORDER BY … ${cursor.peek().upper}`);
    }
    items.push(
      nulls === undefined ? { expr, direction } : { expr, direction, nulls },
    );
  } while (cursor.acceptOp(","));
  return items;
};

const frameBound = (cursor: Cursor, parseExpr: ParseExpr): WindowFrameBound => {
  if (cursor.acceptWord("UNBOUNDED")) {
    if (cursor.acceptWord("PRECEDING")) {
      return { kind: "unboundedPreceding" };
    }
    cursor.expectWord("FOLLOWING");
    return { kind: "unboundedFollowing" };
  }
  if (cursor.acceptWord("CURRENT")) {
    cursor.expectWord("ROW");
    return { kind: "currentRow" };
  }
  const offset = parseExpr(cursor);
  if (cursor.acceptWord("PRECEDING")) {
    return { kind: "preceding", offset };
  }
  cursor.expectWord("FOLLOWING");
  return { kind: "following", offset };
};

export const windowSpec = (
  cursor: Cursor,
  parseExpr: ParseExpr,
): WindowSpec => {
  cursor.expectOp("(");
  const partitionBy: Expr[] = [];
  if (cursor.acceptWord("PARTITION")) {
    cursor.expectWord("BY");
    do {
      partitionBy.push(parseExpr(cursor));
    } while (cursor.acceptOp(","));
  }
  let orderBy: OrderExpr[] = [];
  if (cursor.acceptWord("ORDER")) {
    cursor.expectWord("BY");
    orderBy = parseOrderList(cursor, parseExpr);
  }
  const unitWord =
    cursor.isWord("ROWS") || cursor.isWord("RANGE") ? cursor.next() : undefined;
  if (unitWord === undefined) {
    cursor.expectOp(")");
    return { partitionBy, orderBy };
  }
  const unit = unitWord.upper === "ROWS" ? "rows" : "range";
  let frame: NonNullable<WindowSpec["frame"]>;
  if (cursor.acceptWord("BETWEEN")) {
    const start = frameBound(cursor, parseExpr);
    cursor.expectWord("AND");
    frame = { unit, start, end: frameBound(cursor, parseExpr) };
  } else {
    frame = { unit, start: frameBound(cursor, parseExpr) };
  }
  cursor.expectOp(")");
  return { partitionBy, orderBy, frame };
};
