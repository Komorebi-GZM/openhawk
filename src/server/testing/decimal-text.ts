import type { SqlValue } from "./shift-sqlite.ts";

// https://github.com/dtolnay/ryu/blob/1.0.20/src/pretty/mod.rs
const FIRST_WITH_EXPONENT = 1e16;
const FIRST_WITHOUT_EXPONENT = 1e-5;

const decimalText = (value: number): string => {
  if (!Number.isFinite(value)) {
    return value > 0 ? "inf" : "-inf";
  }
  if (Object.is(value, -0)) {
    return "-0.0";
  }
  const size = Math.abs(value);
  if (
    size >= FIRST_WITH_EXPONENT ||
    (size > 0 && size < FIRST_WITHOUT_EXPONENT)
  ) {
    return value.toExponential().replace("+", "");
  }
  return Number.isInteger(value) ? `${value}.0` : String(value);
};

export const textOf = (value: SqlValue): string | null => {
  if (value === null) {
    return null;
  }
  return typeof value === "number" ? decimalText(value) : String(value);
};
