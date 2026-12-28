import type { BinaryOp, Expr } from "./ast.ts";
import type { Cursor } from "./cursor.ts";
import { aliasOf } from "./cursor.ts";
import { parsePrimary } from "./parse-primary.ts";

const Level = {
  Not: 1,
  Between: 2,
  Nullish: 3,
  NullSafe: 4,
  Distinct: 5,
  IsNull: 6,
  Compare: 8,
  Add: 9,
  Mul: 10,
  Negate: 11,
} as const;

type Level = (typeof Level)[keyof typeof Level];

const COMPARE_OPS: ReadonlyMap<string, BinaryOp> = new Map([
  ["=", "="],
  ["==", "="],
  ["!=", "!="],
  ["<>", "!="],
  ["<", "<"],
  ["<=", "<="],
  [">", ">"],
  [">=", ">="],
  ["~", "=~"],
  ["=~", "=~"],
  ["!~", "!~"],
  ["~*", "=~*"],
  ["=~*", "=~*"],
  ["!~*", "!~*"],
]);

const ADD_OPS: ReadonlyMap<string, BinaryOp> = new Map([
  ["+", "+"],
  ["-", "-"],
  ["||", "||"],
]);

const MUL_OPS: ReadonlyMap<string, BinaryOp> = new Map([
  ["*", "*"],
  ["/", "/"],
  ["%", "%"],
]);

type Infix =
  | { readonly level: Level; readonly build: (left: Expr) => Expr }
  | undefined;

type Operand = (min: number) => Expr;

type Outer = (cursor: Cursor, min: number, allowAlias: boolean) => Expr;

const inList = (
  cursor: Cursor,
  left: Expr,
  negated: boolean,
  operand: Operand,
): Expr => {
  if (cursor.isWord("COHORT")) {
    return cursor.unsupported("IN COHORT");
  }
  const right = operand(Level.Compare + 1);
  if (right.kind === "subquery") {
    return { kind: "in", expr: left, list: right.query, negated };
  }
  if (right.kind === "tuple" || right.kind === "array") {
    return {
      kind: "in",
      expr: left,
      list: right.items,
      written: right.kind,
      negated,
    };
  }
  return { kind: "in", expr: left, list: [right], negated };
};

const binary =
  (op: BinaryOp, level: Level, operand: Operand) =>
  (left: Expr): Expr => ({
    kind: "binary",
    op,
    left,
    right: operand(level + 1),
  });

const between = (
  cursor: Cursor,
  left: Expr,
  negated: boolean,
  operand: Operand,
): Expr => {
  const low = operand(Level.Not);
  cursor.expectWord("AND");
  const high = operand(Level.Between + 1);
  return { kind: "between", expr: left, low, high, negated };
};

const notInfix = (cursor: Cursor, operand: Operand): Infix => {
  if (!cursor.isWord("NOT")) {
    return undefined;
  }
  if (cursor.isWord("IN", 1)) {
    return {
      level: Level.Compare,
      build: (left) => (
        cursor.next(),
        cursor.next(),
        inList(cursor, left, true, operand)
      ),
    };
  }
  if (cursor.isWord("LIKE", 1) || cursor.isWord("ILIKE", 1)) {
    const op = cursor.isWord("LIKE", 1) ? "not like" : "not ilike";
    return {
      level: Level.Compare,
      build: (left) => (
        cursor.next(),
        cursor.next(),
        binary(op, Level.Compare, operand)(left)
      ),
    };
  }
  if (cursor.isWord("BETWEEN", 1)) {
    return {
      level: Level.Between,
      build: (left) => (
        cursor.next(),
        cursor.next(),
        between(cursor, left, true, operand)
      ),
    };
  }
  return undefined;
};

const isInfix = (cursor: Cursor, operand: Operand): Infix => {
  if (
    cursor.isWord("NULL", 1) ||
    (cursor.isWord("NOT", 1) && cursor.isWord("NULL", 2))
  ) {
    const negated = cursor.isWord("NOT", 1);
    return {
      level: Level.IsNull,
      build: (left) => {
        cursor.next();
        cursor.acceptWord("NOT");
        cursor.next();
        return { kind: "isNull", expr: left, negated };
      },
    };
  }
  const negated = cursor.isWord("NOT", 1);
  if (cursor.isWord("DISTINCT", negated ? 2 : 1)) {
    const op = negated ? "is not distinct from" : "is distinct from";
    return {
      level: Level.Distinct,
      build: (left) => {
        cursor.next();
        cursor.acceptWord("NOT");
        cursor.next();
        cursor.expectWord("FROM");
        return binary(op, Level.Distinct, operand)(left);
      },
    };
  }
  return cursor.fail(
    "syntax_error",
    "Expected NULL or DISTINCT FROM after IS.",
    cursor.peek(1),
  );
};

const wordInfix = (cursor: Cursor, operand: Operand): Infix => {
  const token = cursor.peek();
  switch (token.upper) {
    case "IN": {
      return {
        level: Level.Compare,
        build: (left) => (cursor.next(), inList(cursor, left, false, operand)),
      };
    }
    case "LIKE":
    case "ILIKE": {
      const op = token.upper === "LIKE" ? "like" : "ilike";
      return {
        level: Level.Compare,
        build: (left) => (
          cursor.next(),
          binary(op, Level.Compare, operand)(left)
        ),
      };
    }
    case "BETWEEN": {
      return {
        level: Level.Between,
        build: (left) => (cursor.next(), between(cursor, left, false, operand)),
      };
    }
    case "IS": {
      return isInfix(cursor, operand);
    }
    case "IGNORE": {
      return cursor.unsupported("IGNORE NULLS");
    }
    case "NOT": {
      return notInfix(cursor, operand);
    }
    default: {
      return undefined;
    }
  }
};

const opInfix = (cursor: Cursor, operand: Operand): Infix => {
  const { text } = cursor.peek();
  const consume =
    (op: BinaryOp, level: Level) =>
    (left: Expr): Expr => (cursor.next(), binary(op, level, operand)(left));
  const compare = COMPARE_OPS.get(text);
  if (compare !== undefined) {
    return { level: Level.Compare, build: consume(compare, Level.Compare) };
  }
  const add = ADD_OPS.get(text);
  if (add !== undefined) {
    return { level: Level.Add, build: consume(add, Level.Add) };
  }
  const mul = MUL_OPS.get(text);
  if (mul !== undefined) {
    return { level: Level.Mul, build: consume(mul, Level.Mul) };
  }
  if (text === "<=>") {
    return {
      level: Level.NullSafe,
      build: consume("is not distinct from", Level.NullSafe),
    };
  }
  if (text === "??") {
    return {
      level: Level.Nullish,
      build: (left) => {
        cursor.next();
        const right = operand(Level.Nullish + 1);
        return {
          kind: "call",
          name: "ifNull",
          args: [left, right],
          distinct: false,
        };
      },
    };
  }
  return undefined;
};

const infixAt = (cursor: Cursor, operand: Operand): Infix => {
  const token = cursor.peek();
  if (token.kind === "word") {
    return wordInfix(cursor, operand);
  }
  return token.kind === "op" ? opInfix(cursor, operand) : undefined;
};

const prefix = (cursor: Cursor, operand: Operand, outer: Outer): Expr => {
  if (cursor.isWord("NOT")) {
    cursor.next();
    return { kind: "not", expr: operand(Level.Not) };
  }
  if (cursor.isOp("-") && cursor.peek(1).kind !== "number") {
    cursor.next();
    return { kind: "negate", expr: operand(Level.Negate) };
  }
  return parsePrimary(
    cursor,
    (inner) => outer(inner, 0, true),
    (inner) => outer(inner, 0, false),
  );
};

const parseValue = (cursor: Cursor, min: number, outer: Outer): Expr => {
  const operand: Operand = (level) => parseValue(cursor, level, outer);
  cursor.enter();
  let left = prefix(cursor, operand, outer);
  for (;;) {
    const infix = infixAt(cursor, operand);
    if (infix === undefined || infix.level < min) {
      break;
    }
    left = infix.build(left);
  }
  cursor.leave();
  return left;
};

const logical = (
  cursor: Cursor,
  op: "and" | "or",
  left: Expr,
  operand: () => Expr,
): Expr => {
  const exprs =
    left.kind === "logical" && left.op === op && left.called !== true
      ? [...left.exprs]
      : [left];
  do {
    exprs.push(operand());
  } while (cursor.acceptWord(op.toUpperCase()));
  return { kind: "logical", op, exprs };
};

const outer = (cursor: Cursor, min: number, allowAlias: boolean): Expr => {
  cursor.enter();
  let left = parseValue(cursor, Level.Not, outer);
  for (;;) {
    if (min <= 4 && cursor.acceptWord("AND")) {
      left = logical(cursor, "and", left, () => outer(cursor, 5, false));
    } else if (min <= 3 && cursor.acceptWord("OR")) {
      left = logical(cursor, "or", left, () => outer(cursor, 4, false));
    } else if (min <= 2 && cursor.acceptOp("?")) {
      const then = outer(cursor, 0, false);
      cursor.expectOp(":");
      const otherwise = outer(cursor, 2, false);
      left = {
        kind: "case",
        whens: [{ condition: left, result: then }],
        otherwise,
      };
    } else if (min <= 1 && allowAlias && cursor.isWord("AS")) {
      const { position } = cursor.next();
      const name = cursor.peek();
      const alias =
        name.kind === "string"
          ? cursor.next().text
          : aliasOf(cursor, "an alias after AS");
      left = { kind: "alias", expr: left, alias, position };
    } else {
      break;
    }
  }
  cursor.leave();
  return left;
};

export const parseExpr = (cursor: Cursor): Expr => outer(cursor, 0, true);

export const parseExprNoAlias = (cursor: Cursor): Expr =>
  outer(cursor, 0, false);
