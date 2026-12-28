import { and, or, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { Effect, Option } from "effect";
import { RE2JS } from "re2js";

import type { ScanSteps } from "../db/d1.ts";
import { UnreadablePattern } from "../db/failure.ts";
import {
  ilike,
  jsonbText,
  mayContain,
  mayContainAny,
  plainPart,
} from "../db/postgres-text.ts";
import type { PersonPropertyFilter } from "../server/api/person-filter-schema.ts";
import { NUMBER } from "../server/api/person-filter-schema.ts";
import {
  comparison,
  filterValues,
  likeText,
} from "../server/api/person-filters.ts";
import type { ValueOperator } from "../server/api/person-filters.ts";
import { refuseLargeRe2 } from "../server/lib/re2.ts";

type Properties = Readonly<Record<string, unknown>>;
type Test = (text: string) => boolean;

const NUMERIC = new RegExp(NUMBER, "u");
const PARTS =
  /^\s*(?<sign>[-+]?)(?<whole>\d*)\.?(?<fraction>\d*)(?:[eE](?<power>[-+]?\d+))?\s*$/u;

const decimalOf = (text: string) => {
  const {
    sign,
    whole = "",
    fraction = "",
    power,
  } = (NUMERIC.test(text) ? PARTS.exec(text)?.groups : undefined) ?? {};
  return sign === undefined
    ? null
    : {
        units: BigInt(`${whole}${fraction}`) * (sign === "-" ? -1n : 1n),
        power: Number(power ?? 0) - fraction.length,
      };
};

type Decimal = NonNullable<ReturnType<typeof decimalOf>>;

const magnitude = ({ units, power }: Decimal) =>
  units === 0n
    ? Number.NEGATIVE_INFINITY
    : String(units).replace("-", "").length + power;

const difference = (first: Decimal, second: Decimal): bigint => {
  const larger = magnitude(first) - magnitude(second);
  if (larger !== 0) {
    return larger > 0 ? first.units : -second.units;
  }
  const power = Math.min(first.power, second.power);
  return (
    first.units * 10n ** BigInt(first.power - power) -
    second.units * 10n ** BigInt(second.power - power)
  );
};

const compared =
  (holds: (sign: bigint) => boolean): Operator["test"] =>
  (value) => {
    const limit = decimalOf(value);
    return (text) => {
      const number = decimalOf(text);
      return (
        number !== null && limit !== null && holds(difference(number, limit))
      );
    };
  };

const compiled = (pattern: string) => RE2JS.compile(pattern, RE2JS.DOTALL);

interface Operator {
  readonly test: (value: string) => Test;
  readonly pattern?: (value: string) => string;
}

const matching = (pattern: (value: string) => string): Operator => ({
  pattern,
  test: (value) => ilike(pattern(value)),
});

const TESTS: Readonly<
  Record<Exclude<ValueOperator, "between" | "regex">, Operator>
> = {
  exact: { test: (value) => (text) => text === value },
  icontains: matching((value) => `%${likeText(value)}%`),
  starts_with: matching((value) => `${likeText(value)}%`),
  ends_with: matching((value) => `%${likeText(value)}`),
  gt: { test: compared((sign) => sign > 0n) },
  gte: { test: compared((sign) => sign >= 0n) },
  lt: { test: compared((sign) => sign < 0n) },
  lte: { test: compared((sign) => sign <= 0n) },
};

export const propertyText = (value: unknown): string | null => {
  if (value === undefined || value === null) {
    return null;
  }
  return typeof value === "string" ? value : jsonbText(value);
};

const textOf = (properties: Properties, key: string) =>
  Object.hasOwn(properties, key) ? propertyText(properties[key]) : null;

export const some = <Item, Failure>(
  items: readonly Item[],
  holds: (item: Item) => Effect.Effect<boolean, Failure>,
) => Effect.map(Effect.findFirst(items, holds), Option.isSome);

export const every = <Item, Failure>(
  items: readonly Item[],
  holds: (item: Item) => Effect.Effect<boolean, Failure>,
) =>
  Effect.map(
    some(items, (item) => Effect.map(holds(item), (held) => !held)),
    (missed) => !missed,
  );

const testing = (operator: ValueOperator, values: readonly string[]) => {
  if (operator === "between") {
    const [low = "", high = ""] = values;
    const isAbove = TESTS.gte.test(low);
    const isBelow = TESTS.lte.test(high);
    return (text: string) => Effect.sync(() => isAbove(text) && isBelow(text));
  }
  if (operator !== "regex") {
    const tests = values.map((value) => TESTS[operator].test(value));
    return (text: string) =>
      Effect.sync(() => tests.some((test) => test(text)));
  }
  const patterns = values.map((value) => compiled(value));
  return (text: string, steps: ScanSteps) =>
    some(patterns, (pattern) =>
      Effect.map(steps(pattern.programSize() * text.length), () =>
        pattern.matcher(text).find(),
      ),
    );
};

type Passing = (
  properties: Properties,
  steps: ScanSteps,
) => Effect.Effect<boolean, Effect.Error<ReturnType<ScanSteps>>>;

const passing = (filter: PersonPropertyFilter): Passing => {
  const { operator, negated } = comparison(filter);
  if (operator === "is_set" || operator === "is_not_set") {
    return (properties) =>
      Effect.sync(
        () =>
          (textOf(properties, filter.key) !== null) === (operator === "is_set"),
      );
  }
  const test = testing(operator, filterValues(filter.value));
  return (properties, steps) => {
    const text = textOf(properties, filter.key);
    return text === null
      ? Effect.succeed(negated)
      : Effect.map(test(text, steps), (passes) => passes !== negated);
  };
};

export const passingAll = (
  filters: readonly PersonPropertyFilter[],
): Passing => {
  const tests = filters.map((filter) => passing(filter));
  return (properties, steps) => every(tests, (test) => test(properties, steps));
};

export const passingAny = (
  filters: readonly PersonPropertyFilter[],
): Passing => {
  const tests = filters.map((filter) => passing(filter));
  return (properties, steps) => some(tests, (test) => test(properties, steps));
};

const regexes = ({ operator, value }: PersonPropertyFilter) =>
  operator === "regex" || operator === "not_regex" ? filterValues(value) : [];

export const readablePatterns = (filters: readonly PersonPropertyFilter[]) =>
  Effect.try({
    try: () => {
      const patterns = filters.flatMap((filter) => regexes(filter));
      refuseLargeRe2(patterns);
      for (const pattern of patterns) {
        compiled(pattern);
      }
    },
    catch: () => new UnreadablePattern(),
  });

const holding = (
  filter: PersonPropertyFilter,
  value: SQLWrapper,
): SQL | undefined => {
  const { operator } = comparison(filter);
  const values = filterValues(filter.value);
  if (operator === "exact") {
    return sql`${value} in (select value from json_each(${JSON.stringify(values)}))`;
  }
  const pattern =
    operator === "is_set" ||
    operator === "is_not_set" ||
    operator === "between" ||
    operator === "regex"
      ? undefined
      : TESTS[operator].pattern;
  if (pattern === undefined) {
    return undefined;
  }
  const parts = values.map((each) => plainPart(pattern(each)));
  const [part] = parts;
  return part !== undefined && parts.length === 1
    ? mayContain(value, part)
    : mayContainAny(value, parts);
};

export const mayHoldText = (filter: PersonPropertyFilter, text: SQLWrapper) =>
  holding(filter, text) ?? sql`true`;

const mayHold = (filter: PersonPropertyFilter): SQL => {
  const held = holding(filter, sql`e.value`);
  return (
    and(
      sql`e.key = ${filter.key}`,
      held === undefined ? undefined : sql`(e.type <> 'text' or ${held})`,
    ) ?? sql`true`
  );
};

const anyProperty = (
  properties: SQLWrapper,
  filters: readonly PersonPropertyFilter[],
) => sql`exists (select 1 from json_each(${properties}) e
  where e.type <> 'null' and ${or(...filters.map((filter) => mayHold(filter)))})`;

export const mayPassAny = (
  properties: SQLWrapper,
  filters: readonly PersonPropertyFilter[],
) => (filters.length === 0 ? undefined : anyProperty(properties, filters));

export const PREFILTERS = 8;

export const mayPass = (
  properties: SQLWrapper,
  filters: readonly PersonPropertyFilter[],
) =>
  and(
    ...filters
      .filter(
        (filter) =>
          filter.operator !== "is_not_set" && !comparison(filter).negated,
      )
      .slice(0, PREFILTERS)
      .map((filter) => anyProperty(properties, [filter])),
  );
