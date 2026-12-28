import type { Constant } from "./ast.ts";
import type { Cursor } from "./cursor.ts";

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

export const parseNumber = (cursor: Cursor): Constant => {
  const sign = cursor.isOp("-") ? cursor.next() : undefined;
  const token = cursor.next();
  const position = (sign ?? token).position;
  const text = sign === undefined ? token.text : `-${token.text}`;
  const digits = token.text;
  if (/^0[0-9]/u.test(digits)) {
    return cursor.fail(
      "unsupported_number",
      "Numbers can't have leading zeros (HogQL reads them as octal).",
      token,
    );
  }
  if (/^[0-9]+$/u.test(digits)) {
    const value = BigInt(text);
    if (value < INT64_MIN || value > INT64_MAX) {
      return cursor.fail(
        "number_out_of_range",
        "Integers must fit in 64 bits.",
        token,
      );
    }
    return { kind: "constant", value, position };
  }
  const value = Number(text);
  if (!Number.isFinite(value)) {
    return cursor.fail(
      "number_out_of_range",
      "The number is too large.",
      token,
    );
  }
  return { kind: "constant", value, position };
};
