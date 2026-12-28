import { MAX_ROWS } from "../../../shared/query-rows.ts";
import type { Node } from "../ast-walk.ts";
import { children } from "../ast-walk.ts";
import type { Expr, Limit, SelectQuery } from "../ast.ts";
import { catching, strayInterval } from "../errors.ts";
import { parse } from "../parser.ts";
import type { CompileEnv } from "./context.ts";
import { constant, fail } from "./context.ts";
import { packStatement, tooManyRows } from "./pack.ts";
import { statementRangeOf } from "./reference-range.ts";
import { checkedLimit } from "./select-parts.ts";
import type { Compiled, Page } from "./statement.ts";
import {
  earlyOf,
  lowerStatement,
  personColumnsOf,
  printStatement,
  perReferenceOf,
} from "./statement.ts";

export type { CompileEnv, Tier } from "./context.ts";
export type { GroupReassignment } from "./schema.ts";
export { propertyNames } from "./property-names.ts";
export { EMPTY_LAYOUT } from "./schema.ts";
export type { Compiled } from "./statement.ts";

export const DEFAULT_ROWS = 100n;
export const MAX_PAGE_ROWS = MAX_ROWS - 1;
const MAX_MODEL_ROWS = 500n;

export const OFFSET_WITH_PERSONAL_KEY =
  "OFFSET is not supported on queries made with a personal API key. For pagination, use keyset pagination on the `timestamp` column, e.g. `WHERE timestamp > :last_seen_timestamp ORDER BY timestamp LIMIT N`.";

const OFFSET_NEEDS_DEFAULT_LIMIT =
  "An offset only applies to a HogQL query that uses the default row limit: no LIMIT or UNION. Put the OFFSET in the SQL instead.";

const countOf = (limit: Limit | undefined): bigint | undefined => {
  const count = checkedLimit(limit, "top")?.count;
  return count?.kind === "constant" && typeof count.value === "bigint"
    ? count.value
    : undefined;
};

const withLimit = (query: SelectQuery, limit: Limit): SelectQuery => ({
  ...query,
  limit,
});

const splitTop = (
  query: SelectQuery,
): { body: SelectQuery; written: Limit | undefined } => {
  if (query.kind === "select") {
    const { limit, ...body } = query;
    return { body, written: limit };
  }
  const { limit, ...body } = query;
  return { body, written: limit };
};

const wholeNumber = (expr: Expr | undefined): bigint =>
  expr?.kind === "constant" &&
  typeof expr.value === "bigint" &&
  expr.value >= 0n
    ? expr.value
    : fail("unsupported_syntax", "LIMIT must be a whole number.");

const offsetOf = (limit: Limit | undefined): bigint => {
  const offset = checkedLimit(limit, "top")?.offset;
  return offset?.kind === "constant" && typeof offset.value === "bigint"
    ? offset.value
    : 0n;
};

interface Window {
  readonly body: SelectQuery;
  readonly limit: Limit;
  readonly rows: number;
  readonly probe: boolean;
  readonly mustFit?: true;
  readonly page?: Page;
}

const least = (left: bigint, right: bigint) => (left < right ? left : right);

const overCap = (rows: bigint, { engine }: CompileEnv) =>
  engine.maxRows !== undefined && rows > engine.maxRows;

const capped = (rows: bigint, { engine }: CompileEnv) =>
  engine.maxRows === undefined ? rows : least(rows, engine.maxRows);

const probed = (
  body: SelectQuery,
  env: CompileEnv,
  page: Page,
  offset: bigint,
): Window => ({
  body,
  limit: {
    count: constant(capped(BigInt(page.limit) + 1n, env)),
    ...(offset === 0n ? {} : { offset: constant(offset) }),
  },
  rows: page.limit,
  probe: true,
});

interface Limited {
  readonly query: SelectQuery;
  readonly rows: bigint;
}

const limited = (query: SelectQuery, max: bigint): Limited => {
  const own = countOf(query.limit);
  if (query.kind === "select") {
    const rows = least(own ?? DEFAULT_ROWS, max);
    return {
      query:
        rows === own
          ? query
          : withLimit(query, { ...query.limit, count: constant(rows) }),
      rows,
    };
  }
  const members = query.selects.map((member) => limited(member, max));
  const total = members.reduce((sum, { rows }) => sum + rows, 0n);
  return {
    query: { ...query, selects: members.map((member) => member.query) },
    rows: least(own ?? total, total),
  };
};

const hasOffset = (root: SelectQuery): boolean => {
  const stack: Node[] = [root];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (
      ((node.kind === "select" || node.kind === "unionAll") &&
        node.limit?.offset !== undefined) ||
      (node.kind === "select" && node.limitBy?.limit.offset !== undefined)
    ) {
      return true;
    }
    stack.push(...children(node));
  }
  return false;
};

const windowOf = (statement: SelectQuery, env: CompileEnv): Window => {
  const max = env.tier === "model" ? MAX_MODEL_ROWS : BigInt(MAX_ROWS);
  const requested = env.offset ?? 0;
  if (env.personalKey === true && (requested > 0 || hasOffset(statement))) {
    return fail("hogql_query_error", OFFSET_WITH_PERSONAL_KEY);
  }
  const { body, written } = splitTop(statement);
  if (body.kind === "select" && written?.count === undefined) {
    const page = { limit: env.defaultLimit, offset: requested };
    const offset = offsetOf({ offset: constant(BigInt(requested)) });
    return { ...probed(body, env, page, offset), page };
  }
  if (requested > 0) {
    return fail("hogql_error", OFFSET_NEEDS_DEFAULT_LIMIT);
  }
  if (body.kind === "select") {
    const rows = least(wholeNumber(written?.count), max);
    return {
      body,
      limit: { ...checkedLimit({ ...written, count: constant(rows) }, "top") },
      rows: Number(rows),
      probe: false,
    };
  }
  const { query, rows } = limited(
    written === undefined ? body : { ...body, limit: written },
    max,
  );
  const printed = capped(rows, env);
  return {
    body: splitTop(query).body,
    limit: { ...written, count: constant(printed) },
    rows: Number(printed),
    probe: false,
    ...(overCap(rows, env) ? { mustFit: true } : {}),
  };
};

const compileOverBasin = (
  { body, limit, rows, probe, page }: Window,
  env: CompileEnv,
): Compiled => {
  if (body.kind !== "select") {
    return tooManyRows(env);
  }
  const window = { limit: rows, offset: Number(offsetOf(limit)), probe };
  const { compiled, plan } = packStatement(body, env, window);
  return {
    ...compiled,
    pack: plan,
    ...(page === undefined ? {} : { page }),
    ...perReferenceOf(compiled.range, (statementRange) => {
      const again = packStatement(body, env, window, statementRange);
      return { state: again.state, query: () => again.outer };
    }),
  };
};

const compileQuery = (statement: SelectQuery, env: CompileEnv): Compiled => {
  const top = windowOf(statement, env);
  if (overCap(BigInt(top.rows), env)) {
    return compileOverBasin(top, env);
  }
  const { state, lowered } = lowerStatement(top.body, env);
  if (lowered.columns.some(({ ty }) => ty.base === "interval")) {
    throw strayInterval();
  }
  const final = withLimit(lowered.query, top.limit);
  const range = statementRangeOf(state, final);
  return {
    sql: printStatement(final, env.engine),
    ...earlyOf(final, env.engine),
    columns: lowered.columns,
    probe: top.probe,
    limit: top.rows,
    ...(top.mustFit === undefined ? {} : { mustFit: top.mustFit }),
    ...(top.page === undefined ? {} : { page: top.page }),
    personIds: [...state.personIds],
    personColumns: personColumnsOf(lowered.columns),
    physicalColumns: [...state.physical].toSorted(),
    range,
    ...perReferenceOf(range, (statementRange) => {
      const again = lowerStatement(top.body, env, statementRange);
      return {
        state: again.state,
        query: () => withLimit(again.lowered.query, top.limit),
      };
    }),
  };
};

export const compile = catching((text: string, env: CompileEnv) =>
  compileQuery(parse(text, env.values), env),
);
