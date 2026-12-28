import type { Binary, Call, Expr } from "./ast.ts";
import type { Cursor } from "./cursor.ts";
import { isName, NOT_A_FIELD, nameOf } from "./cursor.ts";
import type { Token } from "./lexer.ts";
import { parseNumber } from "./numbers.ts";
import { interval } from "./parse-interval.ts";
import { castTypeName, typeName } from "./parse-types.ts";
import { windowSpec } from "./parse-window.ts";
import { literalOf } from "./values.ts";

type ParseExpr = (cursor: Cursor) => Expr;

const UNSUPPORTED_WORDS: ReadonlyMap<string, string> = new Map([
  ["COLUMNS", "COLUMNS(…)"],
  ["LAMBDA", "lambdas"],
  ["TRIM", "trim(BOTH … FROM …)"],
  ["EXTRACT", "EXTRACT(… FROM …)"],
  ["INF", "inf literals"],
  ["INFINITY", "infinity literals"],
  ["NAN", "nan literals"],
]);

const TRIM_SIDES = ["BOTH", "LEADING", "TRAILING"];

const argList = (
  cursor: Cursor,
  parseExpr: ParseExpr,
): { args: Expr[]; distinct: boolean } => {
  const distinct = cursor.acceptWord("DISTINCT");
  const args: Expr[] = [];
  while (!cursor.isOp(")")) {
    if (cursor.isOp("*") && (cursor.isOp(")", 1) || cursor.isOp(",", 1))) {
      args.push({ kind: "star", position: cursor.next().position });
    } else {
      args.push(parseExpr(cursor));
    }
    if (!cursor.acceptOp(",")) {
      break;
    }
  }
  if (cursor.isWord("ORDER")) {
    cursor.unsupported("ORDER BY inside a function call");
  }
  cursor.expectOp(")");
  return { args, distinct };
};

const call = (cursor: Cursor, name: Token, parseExpr: ParseExpr): Call => {
  cursor.expectOp("(");
  const first = argList(cursor, parseExpr);
  let result: Call = {
    kind: "call",
    name: name.text,
    ...first,
    position: name.position,
  };
  if (cursor.acceptOp("(")) {
    if (first.distinct) {
      cursor.fail(
        "syntax_error",
        "DISTINCT belongs in the argument list, not the parameters.",
      );
    }
    const second = argList(cursor, parseExpr);
    result = {
      ...result,
      params: first.args,
      args: second.args,
      distinct: second.distinct,
    };
  }
  if (cursor.isWord("FILTER") || cursor.isWord("WITHIN")) {
    cursor.unsupported(`${cursor.peek().upper} on a function call`);
  }
  if (cursor.acceptWord("OVER")) {
    if (!cursor.isOp("(")) {
      cursor.unsupported("named windows");
    }
    result = { ...result, over: windowSpec(cursor, parseExpr) };
  }
  return result;
};

const COMPARISONS: ReadonlyMap<string, Binary["op"]> = new Map([
  ["equals", "="],
  ["notEquals", "!="],
  ["less", "<"],
  ["lessOrEquals", "<="],
  ["greater", ">"],
  ["greaterOrEquals", ">="],
]);

const asOperator = (node: Call): Expr => {
  const { name, args } = node;
  const [left, right] = args;
  if (
    node.params !== undefined ||
    node.over !== undefined ||
    node.distinct ||
    left === undefined ||
    right === undefined ||
    args.some((arg) => arg.kind === "star")
  ) {
    return node;
  }
  if (name === "and" || name === "or") {
    return { kind: "logical", op: name, called: true, exprs: args };
  }
  const op = COMPARISONS.get(name);
  return op === undefined || args.length > 2
    ? node
    : { kind: "binary", op, left, right };
};

const caseExpr = (cursor: Cursor, parseExpr: ParseExpr): Expr => {
  const subject = cursor.isWord("WHEN") ? undefined : parseExpr(cursor);
  const whens: { condition: Expr; result: Expr }[] = [];
  while (cursor.acceptWord("WHEN")) {
    const when = parseExpr(cursor);
    cursor.expectWord("THEN");
    whens.push({ condition: when, result: parseExpr(cursor) });
  }
  if (whens.length === 0) {
    cursor.expectWord("WHEN");
  }
  const otherwise = cursor.acceptWord("ELSE") ? parseExpr(cursor) : undefined;
  cursor.expectWord("END");
  return {
    kind: "case",
    whens,
    ...(subject === undefined ? {} : { subject }),
    ...(otherwise === undefined ? {} : { otherwise }),
  };
};

const parenthesized = (cursor: Cursor, parseExpr: ParseExpr): Expr => {
  cursor.expectOp("(");
  if (cursor.isWord("SELECT") || cursor.isWord("WITH")) {
    const query = cursor.selectSet();
    cursor.expectOp(")");
    return { kind: "subquery", query };
  }
  if (
    cursor.isOp("(") &&
    (cursor.isWord("SELECT", 1) || cursor.isWord("WITH", 1))
  ) {
    const query = cursor.selectSet();
    cursor.expectOp(")");
    return { kind: "subquery", query };
  }
  const items: Expr[] = [];
  let trailingComma = false;
  do {
    items.push(parseExpr(cursor));
    trailingComma = cursor.acceptOp(",");
  } while (trailingComma && !cursor.isOp(")"));
  cursor.expectOp(")");
  const [only] = items;
  return items.length === 1 && only !== undefined && !trailingComma
    ? only
    : { kind: "tuple", items };
};

const placeholder = (cursor: Cursor): Expr => {
  const { position } = cursor.expectOp("{");
  const chain = [nameOf(cursor, "a placeholder name")];
  while (cursor.acceptOp(".")) {
    chain.push(nameOf(cursor, "a placeholder field"));
  }
  if (!cursor.isOp("}")) {
    cursor.unsupported(
      "expressions inside {…}; use {filters} or the name of a value",
    );
  }
  cursor.next();
  const [name = "", ...rest] = chain;
  const value =
    rest.length === 0 && Object.hasOwn(cursor.values, name)
      ? cursor.values[name]
      : undefined;
  return value === undefined
    ? { kind: "placeholder", chain, position }
    : literalOf(value, position);
};

const castExpr = (cursor: Cursor, parseExpr: ParseExpr): Expr => {
  const keyword = cursor.next();
  cursor.expectOp("(");
  const expr = parseExpr(cursor);
  cursor.expectWord("AS");
  const type = typeName(cursor);
  cursor.expectOp(")");
  return {
    kind: "cast",
    expr,
    type,
    tryCast: keyword.upper === "TRY_CAST",
    position: keyword.position,
  };
};

const fieldOrCall = (cursor: Cursor, parseExpr: ParseExpr): Expr => {
  const token = cursor.peek();
  if (token.kind === "word" && cursor.isOp("(", 1)) {
    cursor.next();
    return asOperator(call(cursor, token, parseExpr));
  }
  if (token.kind === "word" && NOT_A_FIELD.has(token.upper)) {
    return cursor.fail("syntax_error", `Unexpected ${token.upper}.`);
  }
  cursor.next();
  if (
    token.kind === "word" &&
    (token.upper === "TRUE" || token.upper === "FALSE")
  ) {
    return {
      kind: "constant",
      value: token.upper === "TRUE",
      position: token.position,
    };
  }
  return { kind: "field", chain: [token.text], position: token.position };
};

const parseExprListIn = (
  cursor: Cursor,
  parseExpr: ParseExpr,
  close: string,
): Expr[] => {
  const items: Expr[] = [];
  while (!cursor.isOp(close)) {
    items.push(parseExpr(cursor));
    if (!cursor.acceptOp(",")) {
      break;
    }
  }
  cursor.expectOp(close);
  return items;
};

const atom = (
  cursor: Cursor,
  parseExpr: ParseExpr,
  noAlias: ParseExpr,
): Expr => {
  const token = cursor.peek();
  if (
    token.kind === "number" ||
    (cursor.isOp("-") && cursor.peek(1).kind === "number")
  ) {
    return parseNumber(cursor);
  }
  if (token.kind === "string") {
    cursor.next();
    return { kind: "constant", value: token.text, position: token.position };
  }
  if (token.kind === "op") {
    switch (token.text) {
      case "(": {
        return parenthesized(cursor, parseExpr);
      }
      case "[": {
        cursor.next();
        return {
          kind: "array",
          items: parseExprListIn(cursor, parseExpr, "]"),
        };
      }
      case "{": {
        return placeholder(cursor);
      }
      case "*": {
        cursor.next();
        return { kind: "star", position: token.position };
      }
      default: {
        return cursor.fail("syntax_error", `Unexpected '${token.text}'.`);
      }
    }
  }
  const unsupported = UNSUPPORTED_WORDS.get(token.upper);
  const plainTrim =
    token.upper === "TRIM" &&
    !TRIM_SIDES.some((side) => cursor.isWord(side, 2));
  if (token.kind === "word" && unsupported !== undefined && !plainTrim) {
    return cursor.unsupported(unsupported);
  }
  if (token.kind === "word") {
    switch (token.upper) {
      case "NULL": {
        cursor.next();
        return { kind: "constant", value: null, position: token.position };
      }
      case "CASE": {
        cursor.next();
        return caseExpr(cursor, parseExpr);
      }
      case "CAST":
      case "TRY_CAST": {
        return castExpr(cursor, noAlias);
      }
      case "INTERVAL": {
        const parsed = interval(cursor, noAlias);
        if (parsed !== undefined) {
          return parsed;
        }
        break;
      }
      case "DATE":
      case "TIMESTAMP": {
        if (cursor.peek(1).kind === "string") {
          // PostHog: "Unsupported rule: ColumnExprDate"
          return cursor.unsupported(
            `${token.upper} '…' literals; use toDate('…') or toDateTime('…')`,
          );
        }
        break;
      }
      case "ARRAY": {
        if (cursor.isOp("[", 1)) {
          cursor.next();
          return atom(cursor, parseExpr, noAlias);
        }
        break;
      }
      default: {
        break;
      }
    }
  }
  if (!isName(token)) {
    return cursor.fail("syntax_error", "Expected an expression.");
  }
  return fieldOrCall(cursor, parseExpr);
};

const MAX_CHAIN = 32;

const member = (cursor: Cursor, base: Expr): Expr => {
  const token = cursor.peek();
  if (cursor.isOp("*") && base.kind === "field" && base.chain.length === 1) {
    cursor.next();
    return {
      kind: "star",
      table: base.chain[0] ?? "",
      position: token.position,
    };
  }
  if (token.kind === "number") {
    return cursor.unsupported("tuple access by position (t.1)");
  }
  const name = nameOf(cursor, "a name after '.'");
  if (base.kind !== "field") {
    return cursor.unsupported(
      "'.name' after an expression; use JSONExtract or properties.name",
    );
  }
  const chain = [...base.chain, name];
  while (cursor.isOp(".") && ["word", "qident"].includes(cursor.peek(1).kind)) {
    if (chain.length >= MAX_CHAIN) {
      return cursor.fail(
        "too_complex",
        `A field can have at most ${MAX_CHAIN} parts.`,
      );
    }
    cursor.next();
    chain.push(nameOf(cursor, "a name after '.'"));
  }
  if (chain.length > MAX_CHAIN) {
    return cursor.fail(
      "too_complex",
      `A field can have at most ${MAX_CHAIN} parts.`,
    );
  }
  return { ...base, chain };
};

export const parsePrimary = (
  cursor: Cursor,
  parseExpr: ParseExpr,
  noAlias: ParseExpr = parseExpr,
): Expr => {
  let expr = atom(cursor, parseExpr, noAlias);
  for (;;) {
    if (cursor.acceptOp(".")) {
      expr = member(cursor, expr);
    } else if (cursor.acceptOp("[")) {
      const index = parseExpr(cursor);
      if (cursor.isOp(":")) {
        cursor.unsupported("array slices");
      }
      cursor.expectOp("]");
      expr = { kind: "index", expr, index };
    } else if (cursor.isOp("::")) {
      const { position } = cursor.next();
      expr = {
        kind: "cast",
        expr,
        type: castTypeName(cursor),
        tryCast: false,
        position,
      };
    } else if (cursor.isOp("?.") || cursor.isOp("->")) {
      return cursor.unsupported(`'${cursor.peek().text}'`);
    } else {
      return expr;
    }
  }
};
