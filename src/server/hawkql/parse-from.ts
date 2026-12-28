import type { Join, JoinKind, Relation } from "./ast.ts";
import type { Cursor } from "./cursor.ts";
import {
  ALIAS_KEYWORDS,
  aliasOf,
  KEYWORDS,
  NOT_A_FIELD,
  nameOf,
} from "./cursor.ts";
import { parseExprNoAlias } from "./parse-expr.ts";

const UNSUPPORTED_TABLE_CLAUSES: ReadonlyMap<string, string> = new Map([
  ["FINAL", "FINAL"],
  ["SAMPLE", "SAMPLE"],
  ["ARRAY", "ARRAY JOIN"],
  ["PREWHERE", "PREWHERE"],
  ["USING", "USING"],
]);

const rejectUnsupportedClause = (cursor: Cursor): void => {
  const token = cursor.peek();
  const what =
    token.kind === "word"
      ? UNSUPPORTED_TABLE_CLAUSES.get(token.upper)
      : undefined;
  if (what !== undefined) {
    cursor.unsupported(what);
  }
};

const tableAlias = (cursor: Cursor): string | undefined => {
  if (cursor.acceptWord("AS")) {
    return aliasOf(cursor, "a table alias");
  }
  const token = cursor.peek();
  const bare =
    token.kind === "qident" ||
    (token.kind === "word" &&
      (!KEYWORDS.has(token.upper) || ALIAS_KEYWORDS.has(token.upper)));
  return bare ? aliasOf(cursor, "a table alias") : undefined;
};

const relation = (cursor: Cursor): Relation => {
  const token = cursor.peek();
  if (cursor.acceptOp("(")) {
    if (!(
      cursor.isWord("SELECT") ||
      cursor.isWord("WITH") ||
      cursor.isOp("(")
    )) {
      cursor.unsupported("parenthesized joins");
    }
    const query = cursor.selectSet();
    cursor.expectOp(")");
    const alias = tableAlias(cursor);
    return alias === undefined
      ? { kind: "subqueryRelation", query }
      : { kind: "subqueryRelation", query, alias };
  }
  if (cursor.isOp("{")) {
    cursor.unsupported("placeholders as tables");
  }
  if (token.kind === "word" && NOT_A_FIELD.has(token.upper)) {
    cursor.fail("syntax_error", `Expected a table name, found ${token.upper}.`);
  }
  const chain = [nameOf(cursor, "a table name")];
  while (cursor.acceptOp(".")) {
    chain.push(nameOf(cursor, "a table name"));
  }
  if (cursor.isOp("(")) {
    cursor.unsupported("table functions");
  }
  rejectUnsupportedClause(cursor);
  const alias = tableAlias(cursor);
  rejectUnsupportedClause(cursor);
  return alias === undefined
    ? { kind: "table", chain, position: token.position }
    : { kind: "table", chain, alias, position: token.position };
};

const joinKind = (cursor: Cursor): JoinKind | undefined => {
  if (cursor.acceptOp(",")) {
    return "cross";
  }
  if (cursor.isWord("CROSS") && cursor.isWord("JOIN", 1)) {
    cursor.next();
    cursor.next();
    return "cross";
  }
  if (cursor.acceptWord("JOIN")) {
    return "inner";
  }
  if (cursor.isWord("INNER") && cursor.isWord("JOIN", 1)) {
    cursor.next();
    cursor.next();
    return "inner";
  }
  if (cursor.isWord("LEFT")) {
    cursor.next();
    cursor.acceptWord("OUTER");
    cursor.expectWord("JOIN");
    return "left";
  }
  const other = [
    "RIGHT",
    "FULL",
    "ANY",
    "ALL",
    "ASOF",
    "SEMI",
    "ANTI",
    "NATURAL",
    "POSITIONAL",
    "GLOBAL",
    "PASTE",
    "ARRAY",
    "INNER",
  ];
  const token = cursor.peek();
  if (token.kind === "word" && other.includes(token.upper)) {
    return cursor.unsupported(
      `${token.upper} joins; use INNER, LEFT or CROSS JOIN`,
    );
  }
  return undefined;
};

export const fromClause = (cursor: Cursor): Relation => {
  let left = relation(cursor);
  for (;;) {
    const kind = joinKind(cursor);
    if (kind === undefined) {
      return left;
    }
    const right = relation(cursor);
    if (kind === "cross") {
      left = { kind: "join", join: kind, left, right };
    } else {
      if (cursor.isWord("USING")) {
        cursor.unsupported("JOIN … USING; use ON");
      }
      cursor.expectWord("ON");
      const on = parseExprNoAlias(cursor);
      if (cursor.isOp(",")) {
        cursor.unsupported(
          "a comma after JOIN … ON; combine conditions with AND and write CROSS JOIN",
        );
      }
      const join: Join = { kind: "join", join: kind, left, right, on };
      left = join;
    }
  }
};
