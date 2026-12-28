import type {
  Expr,
  OrderExpr,
  Relation,
  SelectQuery,
  WindowFrameBound,
  WindowSpec,
} from "./ast.ts";
import { internal } from "./errors.ts";

export type Node = Expr | SelectQuery | Relation;

const orderExprs = (items: readonly OrderExpr[]): Expr[] =>
  items.map((item) => item.expr);

const boundExprs = (bound: WindowFrameBound | undefined): Expr[] =>
  bound?.offset === undefined ? [] : [bound.offset];

const windowExprs = (spec: WindowSpec | undefined): Expr[] =>
  spec === undefined
    ? []
    : [
        ...spec.partitionBy,
        ...orderExprs(spec.orderBy),
        ...boundExprs(spec.frame?.start),
        ...boundExprs(spec.frame?.end),
      ];

const optional = <Item>(value: Item | undefined): Item[] =>
  value === undefined ? [] : [value];

const queryChildren = (query: SelectQuery): Node[] => {
  const ctes = query.ctes.map((cte) => cte.query);
  const limit = [
    ...optional(query.limit?.count),
    ...optional(query.limit?.offset),
  ];
  if (query.kind === "unionAll") {
    return [...ctes, ...query.selects, ...orderExprs(query.orderBy), ...limit];
  }
  let groups: Expr[] = [];
  if (query.groupBy?.kind === "exprs") {
    groups = [...query.groupBy.exprs];
  } else if (query.groupBy?.kind === "groupingSets") {
    groups = query.groupBy.sets.flat();
  }
  return [
    ...ctes,
    ...query.columns,
    ...optional(query.from),
    ...optional(query.where),
    ...groups,
    ...optional(query.having),
    ...optional(query.qualify),
    ...orderExprs(query.orderBy),
    ...optional(query.limitBy?.limit.count),
    ...optional(query.limitBy?.limit.offset),
    ...(query.limitBy?.keys ?? []),
    ...limit,
  ];
};

const relationChildren = (relation: Relation): Node[] => {
  switch (relation.kind) {
    case "join": {
      return [relation.left, relation.right, ...optional(relation.on)];
    }
    case "subqueryRelation": {
      return [relation.query];
    }
    case "table":
    case "scoped":
    case "cteRef": {
      return [];
    }
    default: {
      throw internal("unknown relation node");
    }
  }
};

const exprChildren = (expr: Expr): Node[] => {
  switch (expr.kind) {
    case "binary": {
      return [expr.left, expr.right];
    }
    case "logical": {
      return [...expr.exprs];
    }
    case "not":
    case "negate":
    case "isNull":
    case "cast":
    case "alias":
    case "hidden": {
      return [expr.expr];
    }
    case "between": {
      return [expr.expr, expr.low, expr.high];
    }
    case "in": {
      const target = expr.list;
      return "kind" in target ? [expr.expr, target] : [expr.expr, ...target];
    }
    case "case": {
      return [
        ...optional(expr.subject),
        ...expr.whens.flatMap(({ condition, result }) => [condition, result]),
        ...optional(expr.otherwise),
      ];
    }
    case "interval": {
      return [expr.value];
    }
    case "index": {
      return [expr.expr, expr.index];
    }
    case "array":
    case "tuple": {
      return [...expr.items];
    }
    case "subquery": {
      return [expr.query];
    }
    case "call": {
      return [
        ...(expr.params ?? []),
        ...expr.args,
        ...orderExprs(expr.orderBy ?? []),
        ...optional(expr.filter),
        ...windowExprs(expr.over),
      ];
    }
    case "constant":
    case "field":
    case "placeholder":
    case "star":
    case "columnRef": {
      return [];
    }
    default: {
      throw internal("unknown expression node");
    }
  }
};

const isRelation = (node: Expr | Relation): node is Relation =>
  node.kind === "join" ||
  node.kind === "subqueryRelation" ||
  node.kind === "table" ||
  node.kind === "scoped" ||
  node.kind === "cteRef";

export const children = (node: Node): Node[] => {
  if (node.kind === "select" || node.kind === "unionAll") {
    return queryChildren(node);
  }
  return isRelation(node) ? relationChildren(node) : exprChildren(node);
};

export const height = (root: Node): number => {
  let tallest = 0;
  const stack: [Node, number][] = [[root, 1]];
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const [node, depth] = top;
    tallest = Math.max(tallest, depth);
    for (const child of children(node)) {
      stack.push([child, depth + 1]);
    }
  }
  return tallest;
};

export const expandedSize = (
  root: Node,
  cap: number,
  weight: (node: Node) => number = () => 1,
  most: (node: Node) => number = () => cap + 1,
): number => {
  const sizes = new Map<Node, number>();
  const stack: { node: Node; ready: boolean }[] = [
    { node: root, ready: false },
  ];
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const { node, ready } = top;
    if (sizes.has(node)) {
      continue;
    }
    const kids = children(node);
    if (!ready) {
      stack.push({ node, ready: true });
      for (const kid of kids) {
        if (!sizes.has(kid)) {
          stack.push({ node: kid, ready: false });
        }
      }
      continue;
    }
    let total = Math.min(weight(node), cap + 1);
    for (const kid of kids) {
      total += sizes.get(kid) ?? 0;
    }
    sizes.set(node, Math.min(total, cap + 1, most(node)));
  }
  return sizes.get(root) ?? 0;
};

export const holdsSubquery = (roots: readonly Node[]): boolean => {
  const seen = new Set<Node>();
  const stack = [...roots];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.kind === "subquery") {
      return true;
    }
    if (!seen.has(node)) {
      seen.add(node);
      stack.push(...children(node));
    }
  }
  return false;
};

export const wholeNumber = (expr: Expr): bigint | undefined => {
  if (expr.kind === "negate") {
    const inner = wholeNumber(expr.expr);
    return inner === undefined ? undefined : -inner;
  }
  return expr.kind === "constant" && typeof expr.value === "bigint"
    ? expr.value
    : undefined;
};

export const countsEveryRow = (expr: Expr | undefined): boolean =>
  expr?.kind === "cast"
    ? countsEveryRow(expr.expr)
    : expr?.kind === "star" ||
      (expr?.kind === "constant" && expr.value !== null);
