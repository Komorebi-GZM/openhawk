import type { Node } from "../ast-walk.ts";
import { expandedSize } from "../ast-walk.ts";
import type { Expr } from "../ast.ts";
import { READ_ONCE } from "../early-read.ts";
import { overBytes, tooComplex } from "../errors.ts";
import type { Engine } from "../printer.ts";
import { printExpr } from "../printer.ts";

export const MAX_NODES = 20_000;
const MAX_ONCE_NODES = 100;
export const MOST_ONCE = MAX_NODES / MAX_ONCE_NODES;

const utf8 = new TextEncoder();

export const utf8Length = (text: string) => utf8.encode(text).length;

const literalBytes = (node: Node): number =>
  node.kind === "constant" && typeof node.value === "string"
    ? utf8Length(node.value)
    : 0;

export const checkExpanded = (root: Node, engine: Engine): number => {
  const size = expandedSize(root, MAX_NODES, undefined, (node) =>
    node.kind === "call" && node.name === READ_ONCE
      ? MAX_ONCE_NODES
      : MAX_NODES + 1,
  );
  if (size > MAX_NODES) {
    return tooComplex();
  }
  const { maxSqlBytes } = engine;
  if (expandedSize(root, maxSqlBytes, literalBytes) > maxSqlBytes) {
    throw overBytes(maxSqlBytes);
  }
  return size;
};

export const checkTogether = (exprs: readonly Expr[], engine: Engine): void => {
  checkExpanded({ kind: "tuple", items: exprs }, engine);
};

export const printChecked = (expr: Expr, engine: Engine): string => {
  checkExpanded(expr, engine);
  return printExpr(expr, engine);
};
