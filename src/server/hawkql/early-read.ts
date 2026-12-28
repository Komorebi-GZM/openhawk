import type { Node } from "./ast-walk.ts";
import { children } from "./ast-walk.ts";
import type { Expr, SelectQuery } from "./ast.ts";
import { identifier } from "./literal.ts";
import type { Engine } from "./printer.ts";
import { printExpr, printQuery, spell } from "./printer.ts";

export interface EarlyRead {
  readonly sql: string;
  readonly values: readonly string[];
}

const PROPERTY_READS: ReadonlySet<string> = new Set([
  "json_text",
  "json_string",
  "json_int",
  "json_float",
  "json_bool",
  "json_array",
  "json_has",
]);

export const READ_ONCE = "read_once";

const MAX_VALUES = 5;

export const earlyValue = (index: number) => `openhawk_value_${index + 1}`;

const scopedAliases = (query: SelectQuery): ReadonlySet<string> => {
  const aliases = new Set<string>();
  const seen = new Set<Node>();
  const stack: Node[] = [query];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (!seen.has(node)) {
      seen.add(node);
      if (node.kind === "scoped") {
        aliases.add(node.alias);
      }
      stack.push(...children(node));
    }
  }
  return aliases;
};

export const printEarly = (
  query: SelectQuery,
  engine: Engine,
): EarlyRead | undefined => {
  const aliases = scopedAliases(query);
  const values = new Map<string, string>();
  const found = { whole: false, once: false };
  const propertiesOf = (expr: Expr | undefined): string | undefined =>
    expr?.kind === "columnRef" &&
    expr.name === "properties" &&
    expr.relation !== undefined &&
    aliases.has(expr.relation)
      ? expr.relation
      : undefined;
  const keep = (relation: string, value: string) => {
    const column = values.get(value) ?? earlyValue(values.size);
    values.set(value, column);
    return `${identifier(relation)}.${identifier(column)}`;
  };
  const readOnce = (expr: Expr): string | null => {
    const relations = new Set<string | undefined>();
    const value = printExpr(expr, {
      ...engine,
      replace: (each) => {
        if (each.kind !== "columnRef") {
          return null;
        }
        relations.add(propertiesOf(each));
        return "properties";
      },
    });
    const [relation, ...others] = relations;
    found.once ||= relation !== undefined && others.length === 0;
    return relation === undefined || others.length > 0
      ? null
      : keep(relation, value);
  };
  const replace: Engine["replace"] = (expr, print) => {
    if (propertiesOf(expr) !== undefined) {
      found.whole = true;
    }
    if (expr.kind === "call" && expr.name === READ_ONCE) {
      return readOnce(expr);
    }
    if (expr.kind !== "call" || !PROPERTY_READS.has(expr.name)) {
      return null;
    }
    const [source, ...path] = expr.args;
    const relation = propertiesOf(source);
    if (relation === undefined || path.some((key) => key.kind !== "constant")) {
      return null;
    }
    const value = spell(engine, expr.name, [
      "properties",
      ...path.map((key) => print(key)),
    ]);
    return keep(relation, value);
  };
  const sql = printQuery(query, { ...engine, replace });
  return found.whole ||
    values.size === 0 ||
    (values.size > MAX_VALUES && !found.once)
    ? undefined
    : { sql, values: [...values.keys()] };
};
