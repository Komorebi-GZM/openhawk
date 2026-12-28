import type { Statement } from "effect/sql";

import type { Sql } from "../db/pg.ts";
import type { PersonPropertyFilter } from "../server/api/person-filter-schema.ts";
import { NUMBER } from "../server/api/person-filter-schema.ts";
import {
  comparison,
  filterValues,
  likeText,
} from "../server/api/person-filters.ts";
import type { heldByAny, ValueOperator } from "../server/api/person-filters.ts";

const numeric = (sql: Sql, text: Statement.Fragment) =>
  sql`(case when ${text} ~ ${NUMBER} then (${text})::numeric end)`;

const REGEX_TOKEN = /\\(?<escaped>[^])|\[\^?\]?(?:\\[^]|\[:\w+:\]|[^\]])*\]/gu;
const WORD = "[A-Za-z0-9_]";
const WORD_EDGES: ReadonlyMap<string, string> = new Map([
  ["b", `(?:(?<!${WORD})(?=${WORD})|(?<=${WORD})(?!${WORD}))`],
  ["B", `(?:(?<!${WORD})(?!${WORD})|(?<=${WORD})(?=${WORD}))`],
]);
const ASCII_CLASSES: ReadonlyMap<string, string> = new Map([
  ["d", "0-9"],
  ["D", String.raw`\u0001-/:-\U0010FFFF`],
  ["s", String.raw`\t\n\f\r `],
  ["S", String.raw`\u0001-\u0008\u000B\u000E-\u001F!-\U0010FFFF`],
  ["w", "0-9A-Z_a-z"],
  ["W", String.raw`\u0001-/:-@\[-\^\u0060{-\U0010FFFF`],
]);

const inBrackets = (brackets: string): string =>
  brackets.replaceAll(
    /\\(?<escaped>[^])/gu,
    (token, escaped: string) => ASCII_CLASSES.get(escaped) ?? token,
  );

const asciiOnly = (pattern: string): string =>
  pattern.replaceAll(REGEX_TOKEN, (token, escaped?: string) => {
    if (escaped === undefined) {
      return inBrackets(token);
    }
    const listed = ASCII_CLASSES.get(escaped);
    return listed === undefined
      ? (WORD_EDGES.get(escaped) ?? token)
      : `[${listed}]`;
  });

type Test = (
  sql: Sql,
  text: Statement.Fragment,
  value: string,
) => Statement.Fragment;

const ordered =
  (order: string): Test =>
  (sql, text, value) =>
    sql`${numeric(sql, text)} ${sql.literal(order)} ${numeric(sql, sql`${value}::text`)}`;

const TESTS: Readonly<Record<Exclude<ValueOperator, "between">, Test>> = {
  exact: (sql, text, value) => sql`${text} = ${value}`,
  icontains: (sql, text, value) => sql`${text} ilike ${`%${likeText(value)}%`}`,
  starts_with: (sql, text, value) =>
    sql`${text} ilike ${`${likeText(value)}%`}`,
  ends_with: (sql, text, value) => sql`${text} ilike ${`%${likeText(value)}`}`,
  regex: (sql, text, value) => sql`${text} ~ ${asciiOnly(value)}`,
  gt: ordered(">"),
  gte: ordered(">="),
  lt: ordered("<"),
  lte: ordered("<="),
};

interface HeldFilter {
  readonly operator: ValueOperator;
  readonly value?: PersonPropertyFilter["value"];
}

const holds = (
  sql: Sql,
  { operator, value }: HeldFilter,
  text: Statement.Fragment,
) => {
  const values = filterValues(value);
  if (operator === "between") {
    const [low = "", high = ""] = values;
    return sql`(${TESTS.gte(sql, text, low)} and ${TESTS.lte(sql, text, high)})`;
  }
  return values.length === 0
    ? sql`false`
    : sql`(${sql.or(values.map((each) => TESTS[operator](sql, text, each)))})`;
};

const propertyText = (sql: Sql, key: string) => sql`(p.properties ->> ${key})`;

const propertySet = (sql: Sql, key: string) =>
  sql`coalesce(jsonb_typeof(p.properties -> ${key}), 'null') <> 'null'`;

const condition = (sql: Sql, filter: PersonPropertyFilter) => {
  const { operator, negated } = comparison(filter);
  if (operator === "is_set") {
    return propertySet(sql, filter.key);
  }
  if (operator === "is_not_set") {
    return sql`not ${propertySet(sql, filter.key)}`;
  }
  const passes = sql`coalesce(${holds(sql, { ...filter, operator }, propertyText(sql, filter.key))}, false)`;
  return negated ? sql`not ${passes}` : passes;
};

export const filtered = (sql: Sql, filters: readonly PersonPropertyFilter[]) =>
  filters.length === 0
    ? sql``
    : sql`and ${sql.and(filters.map((filter) => condition(sql, filter)))}`;

type Held = ReturnType<typeof heldByAny>["filter"];

export const columnHolds = (
  sql: Sql,
  { operator, ...filter }: Held,
  column: Statement.Fragment,
) =>
  operator === "is_set"
    ? sql`${column} is not null`
    : holds(sql, { ...filter, operator }, column);

export const propertyHolds = (sql: Sql, { operator, ...filter }: Held) =>
  operator === "is_set"
    ? propertySet(sql, filter.key)
    : holds(sql, { ...filter, operator }, propertyText(sql, filter.key));
