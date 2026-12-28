import type {
  Binary,
  Call,
  Case,
  ConstantValue,
  Expr,
  InList,
  OrderExpr,
  Relation,
  SelectQuery,
  WindowFrameBound,
  WindowSpec,
} from "../ast.ts";

const json = (value: unknown): string => JSON.stringify(value);

const constant = (value: ConstantValue): string => {
  if (value === null) {
    return "null";
  }
  if (typeof value === "string") {
    return json(value);
  }
  return String(value);
};

const unit = (name: string): string =>
  `toInterval${name.charAt(0).toUpperCase()}${name.slice(1)}`;

const flat = (op: "and" | "or", exprs: readonly Expr[]): Expr[] =>
  exprs.flatMap((item) =>
    item.kind === "logical" && item.op === op ? flat(op, item.exprs) : [item],
  );

const isNullConstant = (expr: Expr): boolean =>
  expr.kind === "constant" && expr.value === null;

const join = (items: readonly string[]): string => items.join(" ");

const order = (item: OrderExpr, show: (node: Expr) => string): string => {
  const nulls = item.nulls === undefined ? "" : ` nulls ${item.nulls}`;
  return `(${item.direction} ${show(item.expr)}${nulls})`;
};

const bound = (
  value: WindowFrameBound | undefined,
  show: (node: Expr) => string,
): string => {
  if (value === undefined) {
    return "-";
  }
  if (value.kind === "currentRow") {
    return "current";
  }
  if (value.offset === undefined) {
    return value.kind;
  }
  return `${show(value.offset)} ${value.kind}`;
};

const windowForm = (spec: WindowSpec, show: (node: Expr) => string): string => {
  const partition = join(spec.partitionBy.map((item) => show(item)));
  const orderBy = join(spec.orderBy.map((item) => order(item, show)));
  const frame =
    spec.frame === undefined
      ? ""
      : `;${spec.frame.unit} ${bound(spec.frame.start, show)} ${bound(spec.frame.end, show)}`;
  return `(p:[${partition}];o:[${orderBy}]${frame})`;
};

interface Forms {
  readonly expr: (node: Expr) => string;
  readonly query: (node: SelectQuery) => string;
}

const binaryForm = (expr: Binary, show: (node: Expr) => string): string => {
  if (expr.op === "||") {
    return `concat(${show(expr.left)} ${show(expr.right)})`;
  }
  if ((expr.op === "=" || expr.op === "!=") && isNullConstant(expr.right)) {
    return `(${expr.op === "=" ? "isNull" : "isNotNull"} ${show(expr.left)})`;
  }
  if (expr.op === "is distinct from" || expr.op === "is not distinct from") {
    const name = expr.op === "is distinct from" ? "distinct" : "notDistinct";
    return `(${name} ${show(expr.left)} ${show(expr.right)})`;
  }
  return `(${expr.op} ${show(expr.left)} ${show(expr.right)})`;
};

const inForm = (expr: InList, forms: Forms): string => {
  const op = expr.negated ? "not in" : "in";
  const target = expr.list;
  if ("kind" in target) {
    return `(${op} ${forms.expr(expr.expr)} ${forms.query(target)})`;
  }
  const [only] = target;
  const right =
    target.length === 1 && only !== undefined
      ? forms.expr(only)
      : `tuple(${join(target.map((item) => forms.expr(item)))})`;
  return `(${op} ${forms.expr(expr.expr)} ${right})`;
};

const caseForm = (expr: Case, show: (node: Expr) => string): string => {
  const otherwise =
    expr.otherwise === undefined ? "null" : show(expr.otherwise);
  const pairs = expr.whens.flatMap(({ condition, result }) => [
    show(condition),
    show(result),
  ]);
  if (expr.subject !== undefined) {
    return `_caseWithExpression(${join([show(expr.subject), ...pairs, otherwise])})`;
  }
  const name = expr.whens.length === 1 ? "if" : "multiIf";
  return `${name}(${join([...pairs, otherwise])})`;
};

const callForm = (expr: Call, show: (node: Expr) => string): string => {
  const params =
    expr.params === undefined
      ? ""
      : `(${join(expr.params.map((item) => show(item)))})`;
  const args = join(expr.args.map((item) => show(item)));
  const head = `${expr.name}${params}(${expr.distinct ? "distinct " : ""}${args})`;
  return expr.over === undefined
    ? head
    : `${head} over${windowForm(expr.over, show)}`;
};

const exprForm = (expr: Expr, forms: Forms): string => {
  const show = forms.expr;
  switch (expr.kind) {
    case "constant": {
      return constant(expr.value);
    }
    case "field": {
      return `f${json(expr.chain)}`;
    }
    case "placeholder": {
      return `{f${json(expr.chain)}}`;
    }
    case "star": {
      return `f${json(expr.table === undefined ? ["*"] : [expr.table, "*"])}`;
    }
    case "binary": {
      return binaryForm(expr, show);
    }
    case "logical": {
      return `(${expr.op} ${join(flat(expr.op, expr.exprs).map((item) => show(item)))})`;
    }
    case "not": {
      return `(not ${show(expr.expr)})`;
    }
    case "negate": {
      return `(- 0 ${show(expr.expr)})`;
    }
    case "isNull": {
      return `(${expr.negated ? "isNotNull" : "isNull"} ${show(expr.expr)})`;
    }
    case "between": {
      return `(${expr.negated ? "notBetween" : "between"} ${show(expr.expr)} ${show(expr.low)} ${show(expr.high)})`;
    }
    case "in": {
      return inForm(expr, forms);
    }
    case "case": {
      return caseForm(expr, show);
    }
    case "cast": {
      return `(${expr.tryCast ? "tryCast" : "cast"} ${show(expr.expr)} ${expr.type.toLowerCase()})`;
    }
    case "interval": {
      return `${unit(expr.unit)}(${show(expr.value)})`;
    }
    case "index": {
      return `${show(expr.expr)}[${show(expr.index)}]`;
    }
    case "array":
    case "tuple": {
      return `${expr.kind}(${join(expr.items.map((item) => show(item)))})`;
    }
    case "subquery": {
      return forms.query(expr.query);
    }
    case "alias": {
      return `(as ${show(expr.expr)} ${json(expr.alias)})`;
    }
    case "call": {
      return callForm(expr, show);
    }
    case "columnRef":
    case "hidden":
    default: {
      return `<${expr.kind}>`;
    }
  }
};

const relations = (relation: Relation, forms: Forms): string[] => {
  switch (relation.kind) {
    case "table": {
      const alias =
        relation.alias === undefined ? "" : ` ${json(relation.alias)}`;
      return [`(t${json(relation.chain)}${alias})`];
    }
    case "subqueryRelation": {
      const alias =
        relation.alias === undefined ? "" : ` ${json(relation.alias)}`;
      return [`(${forms.query(relation.query)}${alias})`];
    }
    case "join": {
      const [right = ""] = relations(relation.right, forms);
      const on =
        relation.on === undefined ? "" : ` on ${forms.expr(relation.on)}`;
      return [
        ...relations(relation.left, forms),
        `(${relation.join} ${right.slice(1, -1)}${on})`,
      ];
    }
    case "scoped":
    case "cteRef":
    default: {
      return ["<scoped>"];
    }
  }
};

const tail = (query: SelectQuery, show: (node: Expr) => string): string => {
  const parts: string[] = [];
  if (query.orderBy.length > 0) {
    parts.push(
      `order[${join(query.orderBy.map((item) => order(item, show)))}]`,
    );
  }
  if (query.kind === "select" && query.limitBy !== undefined) {
    const { keys, limit } = query.limitBy;
    parts.push(
      `limitBy(${[limit.count, limit.offset].map((part) => (part === undefined ? "-" : show(part))).join(" ")} [${keys.map((key) => show(key)).join(" ")}])`,
    );
  }
  if (query.limit?.count !== undefined) {
    parts.push(`limit ${show(query.limit.count)}`);
  }
  if (query.limit?.offset !== undefined) {
    parts.push(`offset ${show(query.limit.offset)}`);
  }
  return parts.map((part) => ` ${part}`).join("");
};

const ctes = (query: SelectQuery, forms: Forms): string =>
  query.ctes.length === 0
    ? ""
    : ` with{${join(query.ctes.map((cte) => `${json(cte.name)}=${forms.query(cte.query)}`))}}`;

const queryForm = (query: SelectQuery, forms: Forms): string => {
  if (query.kind === "unionAll") {
    const members = join(query.selects.map((member) => forms.query(member)));
    return `(union ${members}${ctes(query, forms)}${tail(query, forms.expr)})`;
  }
  const parts = ["select"];
  if (query.distinct) {
    parts.push("distinct");
  }
  parts.push(`[${join(query.columns.map((item) => forms.expr(item)))}]`);
  if (query.from !== undefined) {
    parts.push(`from[${join(relations(query.from, forms))}]`);
  }
  if (query.where !== undefined) {
    parts.push(`where ${forms.expr(query.where)}`);
  }
  if (query.groupBy?.kind === "exprs") {
    parts.push(
      `group[${join(query.groupBy.exprs.map((item) => forms.expr(item)))}]`,
    );
  } else if (query.groupBy?.kind === "groupingSets") {
    const sets = query.groupBy.sets.map(
      (set) => `[${join(set.map((item) => forms.expr(item)))}]`,
    );
    parts.push(`sets[${join(sets)}]`);
  }
  if (query.having !== undefined) {
    parts.push(`having ${forms.expr(query.having)}`);
  }
  if (query.qualify !== undefined) {
    parts.push(`qualify ${forms.expr(query.qualify)}`);
  }
  return `(${join(parts)}${tail(query, forms.expr)}${ctes(query, forms)})`;
};

const forms: Forms = {
  expr: (expr) => exprForm(expr, forms),
  query: (query) => queryForm(query, forms),
};

export const canonicalExpr = forms.expr;
export const canonicalQuery = forms.query;
