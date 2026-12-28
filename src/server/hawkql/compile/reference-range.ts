import type { Node } from "../ast-walk.ts";
import { children } from "../ast-walk.ts";
import type { Expr, IntervalUnit, Relation, SelectQuery } from "../ast.ts";
import { SCOPED_EVENTS } from "../printer.ts";
import type {
  CompileState,
  EventsScope,
  ReferenceBounds,
  RelationInfo,
} from "./context.ts";
import { conjuncts, namedEvents } from "./named-events.ts";
import { FIRST_MS, LAST_MS, parsedInstant } from "./parsed-instant.ts";
import { keyedRelation } from "./sorted.ts";

type ScopeRange = EventsScope["range"];

const DAY_MS = 86_400_000;
const UNIT_MS: Partial<Record<IntervalUnit, number>> = {
  second: 1000,
  minute: 60_000,
  hour: 3_600_000,
  day: DAY_MS,
  week: 7 * DAY_MS,
};
const UNIT_MONTHS: Partial<Record<IntervalUnit, number>> = {
  month: 1,
  quarter: 3,
  year: 12,
};

const countOf = (expr: Expr): number | undefined => {
  if (expr.kind !== "constant") {
    return undefined;
  }
  const { value } = expr;
  const count =
    typeof value === "bigint" || typeof value === "number"
      ? Number(value)
      : Number.NaN;
  return Number.isSafeInteger(count) ? count : undefined;
};

const shiftedMonths = (ms: number, months: number): number => {
  const date = new Date(ms);
  const total = date.getUTCFullYear() * 12 + date.getUTCMonth() + months;
  const year = Math.floor(total / 12);
  const month = total - year * 12;
  const last = new Date(0);
  last.setUTCFullYear(year, month + 1, 0);
  date.setUTCFullYear(
    year,
    month,
    Math.min(date.getUTCDate(), last.getUTCDate()),
  );
  return date.getTime();
};

interface Instant {
  readonly ms: number;
  readonly date: boolean;
}

const shifted = (
  base: Instant,
  interval: Expr,
  sign: 1 | -1,
): Instant | undefined => {
  if (interval.kind !== "interval") {
    return undefined;
  }
  const count = countOf(interval.value);
  if (count === undefined) {
    return undefined;
  }
  const fixed = UNIT_MS[interval.unit];
  if (fixed !== undefined) {
    const shift = sign * count * fixed;
    return base.date && shift % DAY_MS !== 0
      ? undefined
      : { ms: base.ms + shift, date: base.date };
  }
  const months = UNIT_MONTHS[interval.unit];
  return months === undefined
    ? undefined
    : { ms: shiftedMonths(base.ms, sign * count * months), date: base.date };
};

const dayOf = (ms: number) => ms - (((ms % DAY_MS) + DAY_MS) % DAY_MS);

const inRange = (instant: Instant | undefined) =>
  instant !== undefined && instant.ms >= FIRST_MS && instant.ms <= LAST_MS
    ? instant
    : undefined;

const wholeSecondOf = (expr: Expr): Expr | undefined =>
  expr.kind === "call" &&
  expr.name === "date_trunc" &&
  expr.args[0]?.kind === "constant" &&
  expr.args[0].value === "second"
    ? expr.args[1]
    : undefined;

const castInstant = (
  expr: Extract<Expr, { kind: "cast" }>,
  inner: Instant | undefined,
): Instant | undefined => {
  const type = expr.type.toUpperCase();
  if (expr.tryCast || inner === undefined) {
    return undefined;
  }
  if (type === "TIMESTAMP") {
    return { ms: inner.ms, date: false };
  }
  return type === "DATE" ? { ms: dayOf(inner.ms), date: true } : undefined;
};

const evaluated = new WeakMap<Expr, Instant | null>();

const typedInstantOf = (expr: Expr): Instant | undefined => {
  const known = evaluated.get(expr);
  if (known !== undefined) {
    return known ?? undefined;
  }
  let instant: Instant | undefined;
  if (expr.kind === "constant") {
    const ms =
      typeof expr.value === "string" ? parsedInstant(expr.value) : undefined;
    instant = ms === undefined ? undefined : { ms, date: false };
  } else if (expr.kind === "cast") {
    instant = castInstant(expr, typedInstantOf(expr.expr));
  } else if (expr.kind === "binary" && (expr.op === "+" || expr.op === "-")) {
    const base = typedInstantOf(expr.left);
    instant =
      base === undefined
        ? undefined
        : inRange(shifted(base, expr.right, expr.op === "+" ? 1 : -1));
  } else {
    const inner = wholeSecondOf(expr);
    const base = inner === undefined ? undefined : typedInstantOf(inner);
    instant =
      base === undefined
        ? undefined
        : { ms: base.ms - (((base.ms % 1000) + 1000) % 1000), date: false };
  }
  evaluated.set(expr, instant ?? null);
  return instant;
};

const instantOf = (expr: Expr): number | undefined => typedInstantOf(expr)?.ms;

interface TimestampRef {
  readonly relation: string;
  readonly fill?: number;
  readonly cut?: boolean;
}

const timestampOf = (expr: Expr): TimestampRef | undefined => {
  if (
    expr.kind === "columnRef" &&
    expr.name === "timestamp" &&
    expr.relation !== undefined
  ) {
    return { relation: expr.relation };
  }
  const inner = wholeSecondOf(expr);
  if (inner !== undefined) {
    const ref = timestampOf(inner);
    return ref === undefined ? undefined : { ...ref, cut: true };
  }
  if (
    expr.kind !== "call" ||
    expr.name !== "coalesce" ||
    expr.args.length !== 2
  ) {
    return undefined;
  }
  const [column, fallback] = expr.args;
  const ref = column === undefined ? undefined : timestampOf(column);
  const fill = fallback === undefined ? undefined : instantOf(fallback);
  return ref === undefined || ref.fill !== undefined || fill === undefined
    ? undefined
    : { ...ref, fill };
};

const FLIPPED: Readonly<Record<string, string>> = {
  ">": "<",
  ">=": "<=",
  "<": ">",
  "<=": ">=",
};

interface Bounds {
  lower?: number;
  upper?: number;
}

const ownBounds = (
  own: Bounds | undefined,
  nullFill: boolean,
): ReferenceBounds => {
  if (own === undefined) {
    return {};
  }
  const { lower, upper } = own;
  return {
    ...(lower === undefined ? {} : { lower }),
    ...(upper === undefined || nullFill ? {} : { upper }),
  };
};

const tighten = (bounds: Bounds, op: string, ms: number, fill?: number) => {
  if ((op === ">" || op === ">=") && (fill === undefined || fill < ms)) {
    bounds.lower = Math.max(bounds.lower ?? ms, ms);
  } else if ((op === "<" || op === "<=") && fill === undefined) {
    bounds.upper = Math.min(bounds.upper ?? ms, ms);
  }
};

const boundsByRelation = (where: Expr | undefined): Map<string, Bounds> => {
  const found = new Map<string, Bounds>();
  const at = (relation: string): Bounds => {
    const known = found.get(relation);
    if (known !== undefined) {
      return known;
    }
    const fresh: Bounds = {};
    found.set(relation, fresh);
    return fresh;
  };
  const bound = (ref: TimestampRef, op: string, ms: number | undefined) => {
    if (ms !== undefined) {
      const upper = op === "<" || op === "<=";
      const reach = ref.cut === true && upper ? ms + 1000 : ms;
      tighten(at(ref.relation), op, reach, ref.fill);
    }
  };
  for (const term of conjuncts(where)) {
    if (term.kind === "between" && !term.negated) {
      const ref = timestampOf(term.expr);
      if (ref !== undefined) {
        bound(ref, ">=", instantOf(term.low));
        bound(ref, "<=", instantOf(term.high));
      }
    } else if (term.kind === "binary") {
      const left = timestampOf(term.left);
      const right = timestampOf(term.right);
      const flipped = FLIPPED[term.op];
      if (left !== undefined && right === undefined) {
        bound(left, term.op, instantOf(term.right));
      } else if (
        right !== undefined &&
        left === undefined &&
        flipped !== undefined
      ) {
        bound(right, flipped, instantOf(term.left));
      }
    }
  }
  return found;
};

const iso = (ms: number) => new Date(ms).toISOString();

const scopeRangeOf = (bounds: ReferenceBounds): ScopeRange => ({
  ...(bounds.lower === undefined ? {} : { lower: iso(bounds.lower) }),
  ...(bounds.upper === undefined ? {} : { upper: iso(bounds.upper) }),
});

const sourceOf = (
  state: CompileState,
  range: ScopeRange,
  statement: ScopeRange,
): string | undefined => {
  if (range.lower === statement.lower && range.upper === statement.upper) {
    return undefined;
  }
  const key = `${range.lower ?? ""}/${range.upper ?? ""}`;
  const known = state.scopes.get(key);
  if (known !== undefined) {
    return known.name;
  }
  const name = `${SCOPED_EVENTS}_${state.scopes.size + 1}`;
  state.scopes.set(key, { name, range });
  return name;
};

const withSources = (
  relation: Relation,
  sources: ReadonlyMap<string, string>,
): Relation => {
  if (relation.kind === "scoped") {
    const source = sources.get(relation.alias);
    return source === undefined ? relation : { ...relation, source };
  }
  if (relation.kind === "join") {
    return {
      ...relation,
      left: withSources(relation.left, sources),
      right: withSources(relation.right, sources),
    };
  }
  return relation;
};

export const rangedFrom = (
  state: CompileState,
  relation: Relation | undefined,
  relations: readonly RelationInfo[],
  where: Expr | undefined,
): Relation | undefined => {
  if (relation === undefined) {
    return relation;
  }
  const bounds = boundsByRelation(where);
  const statement = state.statementRange;
  const sources = new Map<string, string>();
  for (const info of relations) {
    if (info.events !== undefined) {
      const own = ownBounds(bounds.get(info.alias), info.nullFill);
      state.references.set(info.alias, own);
      const source =
        statement === undefined
          ? undefined
          : sourceOf(state, scopeRangeOf(own), statement);
      if (source !== undefined) {
        sources.set(info.alias, source);
      }
    }
  }
  const keyed = keyedRelation(state, relation);
  return sources.size === 0 ? keyed : withSources(keyed, sources);
};

const scopedIn = (query: SelectQuery, reachable: boolean) => {
  const bodies = new Map<string, SelectQuery>();
  const seen = new Set<Node>();
  const found: Extract<Relation, { kind: "scoped" }>[] = [];
  const stack: Node[] = [query];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (!seen.has(node)) {
      seen.add(node);
      if (node.kind === "scoped") {
        found.push(node);
      }
      const defined = new Set<Node>();
      if (node.kind === "select" || node.kind === "unionAll") {
        for (const cte of node.ctes) {
          bodies.set(cte.name, cte.query);
          defined.add(cte.query);
        }
      }
      const body = node.kind === "cteRef" ? bodies.get(node.name) : undefined;
      stack.push(
        ...children(node).filter((kid) => !reachable || !defined.has(kid)),
        ...(reachable && body !== undefined ? [body] : []),
      );
    }
  }
  return found;
};

export const statementRangeOf = (
  state: CompileState,
  query: SelectQuery,
): ScopeRange => {
  const references = scopedIn(query, true).map(
    (scoped) => state.references.get(scoped.alias) ?? {},
  );
  const lowers = references.map((own) => own.lower);
  const uppers = references.map((own) => own.upper);
  return references.length === 0
    ? {}
    : {
        ...scopeRangeOf({
          ...(lowers.every((ms) => ms !== undefined)
            ? { lower: Math.min(...lowers) }
            : {}),
          ...(uppers.every((ms) => ms !== undefined)
            ? { upper: Math.max(...uppers) }
            : {}),
        }),
        ...namedEvents(query),
      };
};

export const sourcesIn = (query: SelectQuery): ReadonlySet<string> =>
  new Set(
    scopedIn(query, false).map((scoped) => scoped.source ?? SCOPED_EVENTS),
  );
