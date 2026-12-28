import type { Node } from "../ast-walk.ts";
import { children } from "../ast-walk.ts";
import type { Expr, Relation, Select, TableRef } from "../ast.ts";
import type {
  CompileState,
  CteInfo,
  RelationInfo,
  TimeWindow,
} from "./context.ts";
import { fail } from "./context.ts";
import { boundsOf } from "./time-bounds.ts";

export const SESSION_FIELD = "session";

const MARGIN_MS = 3 * 86_400_000;

const sessionAlias = (events: string) => `$session_of_${events}`;

const tables = (relation: Relation | undefined): TableRef[] => {
  if (relation?.kind === "join") {
    return [...tables(relation.left), ...tables(relation.right)];
  }
  return relation?.kind === "table" ? [relation] : [];
};

const unmatchable = (relation: Relation | undefined): TableRef[] =>
  relation?.kind === "join"
    ? [
        ...unmatchable(relation.left),
        ...(relation.join === "left"
          ? tables(relation.right)
          : unmatchable(relation.right)),
      ]
    : [];

const isTable = (
  table: TableRef,
  name: string,
  ctes: ReadonlyMap<string, CteInfo>,
) =>
  table.chain.length === 1 &&
  table.chain[0] === name &&
  !ctes.has(name) &&
  table.lazyFor === undefined;

const nameOf = (relation: Relation): string | undefined => {
  if (relation.kind === "table") {
    return relation.alias ?? relation.chain.join(".");
  }
  return relation.kind === "subqueryRelation" ? relation.alias : undefined;
};

const relationNames = (relation: Relation | undefined): string[] => {
  if (relation === undefined) {
    return [];
  }
  if (relation.kind === "join") {
    return [...relationNames(relation.left), ...relationNames(relation.right)];
  }
  const name = nameOf(relation);
  return name === undefined ? [] : [name];
};

const joinConditions = (relation: Relation | undefined): Expr[] =>
  relation?.kind === "join"
    ? [
        ...joinConditions(relation.left),
        ...joinConditions(relation.right),
        ...(relation.on === undefined ? [] : [relation.on]),
      ]
    : [];

const ownChains = (select: Select, state: CompileState): string[][] => {
  const chains: string[][] = [];
  const groups =
    select.groupBy?.kind === "exprs"
      ? select.groupBy.exprs
      : (select.groupBy?.sets.flat() ?? []);
  const stack: Node[] = [
    ...select.columns,
    ...(select.where === undefined ? [] : [select.where]),
    ...groups,
    ...(select.having === undefined ? [] : [select.having]),
    ...select.orderBy.map((item) => item.expr),
    ...(select.limitBy?.keys ?? []),
    ...joinConditions(select.from),
  ];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.kind !== "select" && node.kind !== "unionAll") {
      if (node.kind === "field") {
        chains.push([...node.chain]);
      }
      const bound =
        node.kind === "placeholder"
          ? state.env.params?.get(node.chain.join("."))
          : undefined;
      stack.push(...children(node), ...(bound === undefined ? [] : [bound]));
    }
  }
  return chains;
};

const sessionTargets = (
  select: Select,
  state: CompileState,
  ctes: ReadonlyMap<string, CteInfo>,
): ReadonlySet<string> => {
  const events = tables(select.from)
    .filter((table) => isTable(table, "events", ctes))
    .map((table) => table.alias ?? "events");
  const named = new Set(relationNames(select.from));
  const [only] = events;
  const targets = new Set<string>();
  for (const [head, second, third] of ownChains(select, state)) {
    if (
      head === SESSION_FIELD &&
      second !== undefined &&
      !named.has(SESSION_FIELD) &&
      events.length === 1 &&
      only !== undefined
    ) {
      targets.add(only);
    }
    if (
      head !== undefined &&
      second === SESSION_FIELD &&
      third !== undefined &&
      events.includes(head)
    ) {
      targets.add(head);
    }
  }
  if (targets.size > 0 && ctes.has("sessions")) {
    return fail(
      "unsupported_syntax",
      "events.session can't be read next to a CTE named sessions; rename the CTE.",
    );
  }
  return targets;
};

const START_FIELD: Expr = { kind: "field", chain: ["$start_timestamp"] };

export const onSessions = (expr: Expr): Expr => {
  if (expr.kind === "field") {
    return expr.chain.length === 1 && expr.chain[0] === "timestamp"
      ? START_FIELD
      : expr;
  }
  if (expr.kind === "logical") {
    return { ...expr, exprs: expr.exprs.map((part) => onSessions(part)) };
  }
  return expr.kind === "binary"
    ? { ...expr, left: onSessions(expr.left), right: onSessions(expr.right) }
    : expr;
};

export const sessionsOnly = (relations: readonly RelationInfo[]): boolean =>
  relations.some((relation) => relation.unserved?.table === "sessions") &&
  !relations.some((relation) => relation.events !== undefined);

const expandedWhere = (
  where: Expr | undefined,
  state: CompileState,
  rename: boolean,
): Expr | undefined => {
  if (where?.kind === "logical" && where.op === "and") {
    return {
      ...where,
      exprs: where.exprs.flatMap((part) => {
        const expanded = expandedWhere(part, state, rename);
        return expanded === undefined ? [] : [expanded];
      }),
    };
  }
  if (where?.kind !== "placeholder") {
    return where;
  }
  const bound = state.env.params?.get(where.chain.join("."));
  if (bound === undefined) {
    return where;
  }
  return rename ? onSessions(bound) : bound;
};

const widened = (window: TimeWindow): TimeWindow => ({
  ...(window.lower === undefined ? {} : { lower: window.lower - MARGIN_MS }),
  ...(window.upper === undefined ? {} : { upper: window.upper + MARGIN_MS }),
});

const sessionJoin = (
  state: CompileState,
  left: Relation,
  name: string,
  window: TimeWindow,
): Relation => {
  const session: TableRef = {
    kind: "table",
    chain: ["sessions"],
    alias: sessionAlias(name),
    lazyFor: name,
  };
  state.sessionWindows.set(session, widened(window));
  return {
    kind: "join",
    join: "left",
    left,
    right: session,
    on: {
      kind: "binary",
      op: "=",
      left: { kind: "field", chain: [sessionAlias(name), "session_id"] },
      right: {
        kind: "call",
        name: "lower",
        args: [{ kind: "field", chain: [name, "$session_id"] }],
        distinct: false,
      },
    },
  };
};

const placed = (
  relation: Relation,
  name: string,
  join: (left: Relation) => Relation,
): Relation => {
  if (relation.kind !== "join") {
    return join(relation);
  }
  return relationNames(relation.left).includes(name)
    ? { ...relation, left: placed(relation.left, name, join) }
    : join(relation);
};

const isColumn = (expr: Expr, table: string, column: string) =>
  expr.kind === "field" &&
  (expr.chain.length === 1 ||
    (expr.chain.length === 2 && expr.chain[0] === table)) &&
  expr.chain.at(-1) === column;

const isRenamed = (select: Select, table: string, column: string) =>
  select.columns.some(
    (each) =>
      each.kind === "alias" &&
      each.alias.toLowerCase() === column &&
      !isColumn(each.expr, table, column),
  );

export const withSessions = (
  state: CompileState,
  select: Select,
  ctes: ReadonlyMap<string, CteInfo>,
): Relation | undefined => {
  const { from } = select;
  if (from === undefined) {
    return from;
  }
  const now = Date.parse(state.env.now);
  const named = tables(from);
  const where = expandedWhere(
    select.where,
    state,
    !named.some((table) => isTable(table, "events", ctes)),
  );
  const windowOf = (table: string, column: string) =>
    boundsOf(
      where,
      table,
      named.length === 1 && !isRenamed(select, table, column),
      now,
      column,
    );
  const defaulted = new Set(unmatchable(from));
  for (const table of named) {
    if (isTable(table, "sessions", ctes)) {
      const { lower, upper } = windowOf(
        table.alias ?? "sessions",
        "$start_timestamp",
      );
      state.sessionWindows.set(
        table,
        widened({
          ...(lower === undefined ? {} : { lower }),
          ...(upper === undefined || defaulted.has(table) ? {} : { upper }),
        }),
      );
    }
  }
  let joined = from;
  for (const name of sessionTargets(select, state, ctes)) {
    joined = placed(joined, name, (left) =>
      sessionJoin(state, left, name, windowOf(name, "timestamp")),
    );
  }
  return joined;
};

export const attachSessions = (
  infos: readonly RelationInfo[],
): RelationInfo[] => {
  const lazy = new Map(
    infos.flatMap((info) =>
      info.lazyFor === undefined ? [] : [[info.lazyFor, info] as const],
    ),
  );
  const attached: RelationInfo[] = [];
  for (const info of infos) {
    const session = lazy.get(info.name);
    if (info.lazyFor === undefined) {
      attached.push(
        session === undefined || info.events === undefined
          ? info
          : { ...info, session },
      );
    }
  }
  return attached;
};

export const withLazySessions = (
  relations: readonly RelationInfo[],
): RelationInfo[] =>
  relations.flatMap((relation) =>
    relation.session === undefined ? [relation] : [relation, relation.session],
  );
