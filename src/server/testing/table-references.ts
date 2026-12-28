import { Predicate, Result } from "effect";
import { parseSync } from "libpg-query";

type Node = Readonly<Record<string, unknown>>;

const field = (value: unknown, key: string): unknown =>
  Predicate.isObject(value) ? value[key] : undefined;

const parsedStatements = (text: string): readonly unknown[] =>
  (parseSync(text).stmts ?? []).map((item: unknown) => field(item, "stmt"));

const commonTableExpressions = (withClause: Node) => {
  const ctes = withClause["ctes"];
  return Array.isArray(ctes)
    ? ctes.map((cte: unknown) => {
        const inner = field(cte, "CommonTableExpr");
        const name = field(inner, "ctename");
        return {
          name: typeof name === "string" ? name : "",
          query: field(inner, "ctequery"),
        };
      })
    : [];
};

const MANY_REFERENCES = 2;
type Scope = ReadonlyMap<string, () => number>;
type Counter = (value: unknown, scope: Scope) => number;
const saturate = (count: number) => Math.min(MANY_REFERENCES, count);
const withScope = (withClause: Node, outer: Scope, count: Counter): Scope => {
  const ctes = commonTableExpressions(withClause);
  const recursive = withClause["recursive"] === true;
  const scope = new Map(outer);
  for (const [index, cte] of ctes.entries()) {
    const visible = recursive
      ? scope
      : new Map([
          ...outer,
          ...ctes
            .slice(0, index)
            .map(
              (before) =>
                [
                  before.name,
                  scope.get(before.name) ?? (() => MANY_REFERENCES),
                ] as const,
            ),
        ]);
    let state: "new" | "busy" | number = "new";
    let selfReferenced = false;
    scope.set(cte.name, () => {
      if (state === "busy") {
        selfReferenced = true;
        return 0;
      }
      if (state === "new") {
        state = "busy";
        const reads = count(cte.query, visible);
        state = selfReferenced && reads > 0 ? MANY_REFERENCES : reads;
      }
      return state;
    });
  }
  return scope;
};
export const tableReferences = (text: string, table: string): number => {
  const parsed = Result.try(() => parsedStatements(text));
  if (Result.isFailure(parsed)) {
    return MANY_REFERENCES;
  }
  const statements = parsed.success;
  const count: Counter = (value, scope) => {
    if (Array.isArray(value)) {
      return saturate(
        value.reduce(
          (total: number, item: unknown) => total + count(item, scope),
          0,
        ),
      );
    }
    if (!Predicate.isObject(value)) {
      return 0;
    }
    let inner = scope;
    if (Predicate.isObject(value["withClause"])) {
      inner = withScope(value["withClause"], scope, count);
    }
    let total = 0;
    for (const [key, child] of Object.entries(value)) {
      if (key === "withClause") {
        continue;
      }
      if (key === "RangeVar" && Predicate.isObject(child)) {
        const name = child["relname"];
        const cte =
          child["schemaname"] === undefined
            ? inner.get(String(name))
            : undefined;
        const direct = name === table ? 1 : 0;
        total += cte === undefined ? direct : cte();
        continue;
      }
      total += count(child, inner);
    }
    return saturate(total);
  };
  return count(statements, new Map());
};
