import type { DatabaseSync } from "node:sqlite";

const BESIDE_BOOLEAN =
  /'(?:''|[^'])*'|"(?:""|[^"])*"| (?:[=<>]|!=|<>|<=|>=|IS (?:NOT )?DISTINCT FROM|(?:NOT )?IN) \(?(?:TRUE|FALSE)\b/gu;

const NOT_AN_OPERAND = /\b(?:END|TRUE|FALSE)$/u;

export const besideBooleans = (
  sql: string,
  operandStart: (sql: string, end: number) => number,
): string => {
  let out = sql;
  const found = [...sql.matchAll(BESIDE_BOOLEAN)].filter(
    ({ 0: text, index }) =>
      text.startsWith(" ") && !NOT_AN_OPERAND.test(sql.slice(0, index)),
  );
  for (const { index } of found.toReversed()) {
    const start = operandStart(out, index);
    out = `${out.slice(0, start)}oh_not_text(${out.slice(start, index)})${out.slice(index)}`;
  }
  return out;
};

export const registerBooleans = (db: DatabaseSync) => {
  db.function("oh_not_text", (value) => {
    if (typeof value === "string") {
      throw new Error(
        "Cannot infer common argument type for comparison operation Utf8 = Boolean",
      );
    }
    return value;
  });
};
