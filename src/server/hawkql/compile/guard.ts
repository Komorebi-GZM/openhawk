import type { Node } from "../ast-walk.ts";
import { children } from "../ast-walk.ts";
import type { Expr } from "../ast.ts";
import { call, cast, constant, fail } from "./context.ts";

const readsColumn = (root: Node): boolean => {
  const seen = new Set<Node>();
  const stack: Node[] = [root];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.kind === "columnRef") {
      return true;
    }
    if (!seen.has(node)) {
      seen.add(node);
      stack.push(...children(node));
    }
  }
  return false;
};

export const columnGuard = (
  message: string,
  value: Expr,
  type: "BIGINT" | "TIMESTAMP",
): Expr => {
  if (!readsColumn(value)) {
    return fail(
      "constant_guard",
      "This expression needs a column: HawkQL can't check a constant here at run time.",
    );
  }
  const dot = call(
    "substr",
    call("concat", constant("."), cast(value, "VARCHAR")),
    constant(1n),
    constant(1n),
  );
  return {
    kind: "cast",
    expr: call("concat", constant(message), dot),
    type,
    tryCast: false,
    ...(type === "TIMESTAMP" ? { canFail: true } : {}),
  };
};

const FAILED_GUARD = /["'](?<message>HawkQL [^"']+\.)["']/u;

export const failedGuard = (engineError: string): string | undefined =>
  FAILED_GUARD.exec(engineError)?.groups?.["message"];
