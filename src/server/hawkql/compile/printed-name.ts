import type { Node } from "../ast-walk.ts";
import { children } from "../ast-walk.ts";
import type {
  Binary,
  BinaryOp,
  Call,
  Case,
  Expr,
  InList,
  WindowFrameBound,
  WindowSpec,
} from "../ast.ts";
import { internal } from "../errors.ts";
import { CAST_TARGETS } from "./types.ts";

const OPERATORS: ReadonlyMap<BinaryOp, string> = new Map([
  ["+", "plus"],
  ["-", "minus"],
  ["*", "multiply"],
  ["/", "divide"],
  ["%", "modulo"],
  ["=", "equals"],
  ["!=", "notEquals"],
  ["<", "less"],
  ["<=", "lessOrEquals"],
  [">", "greater"],
  [">=", "greaterOrEquals"],
  ["like", "like"],
  ["not like", "notLike"],
  ["ilike", "ilike"],
  ["not ilike", "notILike"],
  ["=~", "match"],
]);

const ESCAPES: ReadonlyMap<string, string> = new Map([
  ["\b", String.raw`\b`],
  ["\f", String.raw`\f`],
  ["\r", String.raw`\r`],
  ["\n", String.raw`\n`],
  ["\t", String.raw`\t`],
  ["\0", String.raw`\0`],
  ["\u0007", String.raw`\a`],
  ["\v", String.raw`\v`],
  ["\\", String.raw`\\`],
]);

const quoted = (text: string, quote: string, escapedQuote: string) =>
  `${quote}${Array.from(text, (char) =>
    char === quote ? escapedQuote : (ESCAPES.get(char) ?? char),
  ).join("")}${quote}`;

const identifier = (name: string) =>
  /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(name) ? name : quoted(name, "`", "``");

const ALIASES: ReadonlyMap<string, string> = new Map([
  ["toInt64", "toInt"],
  ["toInt64OrNull", "toInt"],
  ["toIntOrNull", "toInt"],
  ["toInt64OrZero", "toIntOrZero"],
  ["toInt64OrDefault", "toIntOrDefault"],
  ["toFloat64", "toFloat"],
  ["toFloat64OrZero", "toFloatOrZero"],
  ["toFloat64OrDefault", "toFloatOrDefault"],
  ["parseDateTimeBestEffortOrNull", "parseDateTimeBestEffort"],
  ["toDateTimeOrNull", "toDateTime"],
  ["toDateOrNull", "toDate"],
  ["toTimezone", "toTimeZone"],
  ["toStartOfFiveMinute", "toStartOfFiveMinutes"],
  ["trimBoth", "trim"],
  ["leftUTF8", "left"],
  ["rightUTF8", "right"],
]);

const UNNAMED: ReadonlySet<Node["kind"]> = new Set([
  "columnRef",
  "hidden",
  "placeholder",
  "select",
  "subquery",
  "unionAll",
]);

const isUnnamed = (node: Node): boolean =>
  UNNAMED.has(node.kind) || children(node).some((child) => isUnnamed(child));

type Print = (expr: Expr) => string;

const list = (exprs: readonly Expr[], print: Print) =>
  exprs.map((expr) => print(expr)).join(", ");

const text = (value: string) => quoted(value, "'", String.raw`\'`);

const float = (value: number): string => {
  const size = Math.abs(value);
  if (size !== 0 && (size < 1e-4 || size >= 1e16)) {
    return value
      .toExponential()
      .replace(/e(?<sign>[+-])(?<digit>\d)$/u, "e$<sign>0$<digit>");
  }
  if (Object.is(value, -0)) {
    return "-0.0";
  }
  return Number.isInteger(value) ? `${value}.0` : String(value);
};

type Chain = readonly (string | bigint)[];

const chainOf = (expr: Expr): Chain | undefined => {
  if (expr.kind === "field") {
    return expr.chain;
  }
  if (expr.kind !== "index" || expr.index.kind !== "constant") {
    return undefined;
  }
  const { value } = expr.index;
  const chain = chainOf(expr.expr);
  return chain?.includes("properties") === true &&
    (typeof value === "string" || typeof value === "bigint")
    ? [...chain, value]
    : undefined;
};

const chained = (chain: Chain) =>
  chain
    .map((name) => (typeof name === "string" ? identifier(name) : name))
    .join(".");

const operand = (expr: Expr, print: Print) =>
  expr.kind === "alias" ? `(${print(expr)})` : print(expr);

const joinedText = (expr: Expr): readonly Expr[] => {
  if (expr.kind === "binary" && expr.op === "||") {
    return [...joinedText(expr.left), ...joinedText(expr.right)];
  }
  return expr.kind === "call" && expr.name === "concat" ? expr.args : [expr];
};

const binary = (expr: Binary, print: Print): string => {
  const { op, left, right } = expr;
  if (op === "||") {
    return `concat(${list(joinedText(expr), print)})`;
  }
  if (op === "is distinct from" || op === "is not distinct from") {
    return `${operand(left, print)} ${op.toUpperCase()} ${operand(right, print)}`;
  }
  const pattern =
    op.endsWith("*") && op !== "*"
      ? `concat('(?i)', ${print(right)})`
      : print(right);
  const called = `${OPERATORS.get(op) ?? "match"}(${print(left)}, ${pattern})`;
  return op.startsWith("!~") ? `not(${called})` : called;
};

const terms = (op: "and" | "or", exprs: readonly Expr[]): readonly Expr[] =>
  exprs.flatMap((expr) =>
    expr.kind === "logical" && expr.op === op && expr.called !== true
      ? terms(op, expr.exprs)
      : [expr],
  );

const member = (expr: InList, print: Print): string => {
  const items = "kind" in expr.list ? "" : list(expr.list, print);
  const forms = {
    array: `[${items}]`,
    tuple: `tuple(${items})`,
    single: items,
  };
  return `${expr.negated ? "notIn" : "in"}(${print(expr.expr)}, ${forms[expr.written ?? "single"]})`;
};

const cases = ({ subject, whens, otherwise }: Case, print: Print): string => {
  const args = [
    ...(subject === undefined ? [] : [subject]),
    ...whens.flatMap(({ condition, result }) => [condition, result]),
    otherwise ?? { kind: "constant" as const, value: null },
  ];
  const name = whens.length === 1 ? "if" : "multiIf";
  return `${subject === undefined ? name : "_caseWithExpression"}(${list(args, print)})`;
};

const casted = (value: string, type: string, timezone: string): string => {
  const forms: Readonly<Record<string, string>> = {
    integer: `toInt64(${value})`,
    float: `toFloat64(${value})`,
    boolean: `accurateCastOrNull(${value}, 'Bool')`,
    date: `toDate(${value})`,
    datetime: `toDateTime(${value}, ${text(timezone)})`,
  };
  return (
    forms[CAST_TARGETS.get(type.toLowerCase()) ?? ""] ?? `toString(${value})`
  );
};

const BOUNDS: Readonly<Record<WindowFrameBound["kind"], string>> = {
  unboundedPreceding: "UNBOUNDED PRECEDING",
  unboundedFollowing: "UNBOUNDED FOLLOWING",
  currentRow: "CURRENT ROW",
  preceding: "PRECEDING",
  following: "FOLLOWING",
};

const bound = ({ kind, offset }: WindowFrameBound, print: Print) =>
  offset === undefined ? BOUNDS[kind] : `${print(offset)} ${BOUNDS[kind]}`;

const windowed = (
  { partitionBy, orderBy, frame }: WindowSpec,
  print: Print,
): string =>
  [
    ...(partitionBy.length === 0
      ? []
      : [`PARTITION BY ${list(partitionBy, print)}`]),
    ...(orderBy.length === 0
      ? []
      : [
          `ORDER BY ${orderBy.map(({ expr, direction }) => `${print(expr)} ${direction.toUpperCase()}`).join(", ")}`,
        ]),
    ...(frame === undefined
      ? []
      : [
          frame.end === undefined
            ? `${frame.unit.toUpperCase()} ${bound(frame.start, print)}`
            : `${frame.unit.toUpperCase()} BETWEEN ${bound(frame.start, print)} AND ${bound(frame.end, print)}`,
        ]),
  ].join(" ");

const WHOLE_FRAME: WindowSpec["frame"] = {
  unit: "rows",
  start: { kind: "unboundedPreceding" },
  end: { kind: "unboundedFollowing" },
};

const call = (expr: Call, print: Print): string => {
  const { name, params, args, distinct, over } = expr;
  const given = params === undefined ? "" : `(${list(params, print)})`;
  const values = `${distinct ? "DISTINCT " : ""}${list(args, print)}`;
  if (over === undefined) {
    return `${ALIASES.get(name) ?? name}${given}(${values})`;
  }
  if (name !== "lag" && name !== "lead") {
    return `${name}${given}(${values}) OVER (${windowed(over, print)})`;
  }
  const [value, ...rest] = args.map((arg) => print(arg));
  const frame =
    over.frame ?? (over.orderBy.length > 0 ? WHOLE_FRAME : undefined);
  return `${name}InFrame(${[`toNullable(${value})`, ...rest].join(", ")}) OVER (${windowed({ ...over, ...(frame === undefined ? {} : { frame }) }, print)})`;
};

const printed = (expr: Expr, timezone: string): string => {
  const print: Print = (inner) => printed(inner, timezone);
  switch (expr.kind) {
    case "constant": {
      if (expr.value === null) {
        return "NULL";
      }
      if (typeof expr.value === "string") {
        return text(expr.value);
      }
      return typeof expr.value === "number"
        ? float(expr.value)
        : String(expr.value);
    }
    case "field": {
      return chained(expr.chain);
    }
    case "star": {
      return "*";
    }
    case "binary": {
      return binary(expr, print);
    }
    case "logical": {
      const items = expr.called ? expr.exprs : terms(expr.op, expr.exprs);
      return `${expr.op}(${list(items, print)})`;
    }
    case "not": {
      return `not(${print(expr.expr)})`;
    }
    case "negate": {
      return `minus(0, ${print(expr.expr)})`;
    }
    case "isNull": {
      return `${expr.negated ? "notEquals" : "equals"}(${print(expr.expr)}, NULL)`;
    }
    case "between": {
      return `${operand(expr.expr, print)}${expr.negated ? " NOT" : ""} BETWEEN ${operand(expr.low, print)} AND ${operand(expr.high, print)}`;
    }
    case "in": {
      return member(expr, print);
    }
    case "case": {
      return cases(expr, print);
    }
    case "cast": {
      return casted(print(expr.expr), expr.type, timezone);
    }
    case "interval": {
      return `toInterval${expr.unit.charAt(0).toUpperCase()}${expr.unit.slice(1)}(${print(expr.value)})`;
    }
    case "index": {
      const chain = chainOf(expr);
      const loose =
        ["alias", "between"].includes(expr.expr.kind) ||
        (expr.expr.kind === "binary" && expr.expr.op.startsWith("is "));
      return chain === undefined
        ? `${loose ? `(${print(expr.expr)})` : print(expr.expr)}[${print(expr.index)}]`
        : chained(chain);
    }
    case "array": {
      return `[${list(expr.items, print)}]`;
    }
    case "tuple": {
      return `tuple(${list(expr.items, print)})`;
    }
    case "alias": {
      return `${operand(expr.expr, print)} AS ${identifier(expr.alias)}`;
    }
    case "call": {
      return call(expr, print);
    }
    case "columnRef":
    case "hidden":
    case "placeholder":
    case "subquery":
    default: {
      throw internal(`${expr.kind} has no name`);
    }
  }
};

export const printedName = (expr: Expr, timezone: string): string | undefined =>
  isUnnamed(expr) ? undefined : printed(expr, timezone);
