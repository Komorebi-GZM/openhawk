import { Predicate } from "effect";

export const typeName = (value: unknown): string => {
  if (value === null) {
    return "NoneType";
  }
  if (typeof value === "string") {
    return "str";
  }
  if (typeof value === "boolean") {
    return "bool";
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? "int" : "float";
  }
  return Array.isArray(value) ? "list" : "dict";
};

const quoted = (text: string): string =>
  text.includes("'") && !text.includes('"') ? `"${text}"` : `'${text}'`;

export const pythonText = (value: unknown, nested = false): string => {
  if (typeof value === "string") {
    return nested ? quoted(value) : value;
  }
  if (typeof value === "boolean") {
    return value ? "True" : "False";
  }
  if (value === null) {
    return "None";
  }
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value;
    return `[${items.map((item) => pythonText(item, true)).join(", ")}]`;
  }
  if (Predicate.isObject(value)) {
    const entries = Object.entries(value).map(
      ([key, item]) => `${quoted(key)}: ${pythonText(item, true)}`,
    );
    return `{${entries.join(", ")}}`;
  }
  return typeof value === "number" ? String(value) : "";
};

export const truthy = (value: unknown): boolean => {
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (Predicate.isObjectOrArray(value)) {
    return Object.keys(value).length > 0;
  }
  return Boolean(value);
};
