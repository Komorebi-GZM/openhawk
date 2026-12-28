import type { Constant, Expr } from "./ast.ts";
import type { Position } from "./errors.ts";
import { invalidQuery } from "./errors.ts";
import type { Token } from "./lexer.ts";
import { MAX_QUERY_LENGTH } from "./lexer.ts";

export type QueryValues = Readonly<Record<string, unknown>>;

const constantOf = (value: unknown, position: Position): Constant => {
  if (typeof value === "number" && Number.isInteger(value)) {
    if (!Number.isSafeInteger(value)) {
      throw invalidQuery(
        "number_out_of_range",
        "This whole number is too large to read exactly. Send it as text and use toInt().",
        position,
      );
    }
    return { kind: "constant", value: BigInt(value), position };
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return { kind: "constant", value, position };
  }
  throw invalidQuery(
    "unsupported_value",
    "A value can be text, a number, true, false, null or a list of these.",
    position,
  );
};

export const literalOf = (value: unknown, position: Position): Expr =>
  Array.isArray(value)
    ? { kind: "array", items: value.map((item) => constantOf(item, position)) }
    : constantOf(value, position);

const isOp = (token: Token | undefined, op: string) =>
  token?.kind === "op" && token.text === op;

export const checkFilledLength = (
  text: string,
  tokens: readonly Token[],
  values: QueryValues,
) => {
  let length = text.length;
  for (const [index, { text: name }] of tokens.entries()) {
    if (
      isOp(tokens[index - 1], "{") &&
      isOp(tokens[index + 1], "}") &&
      Object.hasOwn(values, name)
    ) {
      length += [values[name]]
        .flat()
        .reduce<number>((total, item) => total + String(item).length + 2, 0);
      if (length > MAX_QUERY_LENGTH) {
        throw invalidQuery(
          "query_too_long",
          `A query with its values filled in can be at most ${MAX_QUERY_LENGTH} characters long.`,
        );
      }
    }
  }
};
