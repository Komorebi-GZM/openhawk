import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Result } from "effect";

import { checkLakeQuery } from "../../../cloud/lake/lake-query.ts";
import { loadParser } from "../../../cloud/sql/check-query.ts";
import { HawkQLError } from "../errors.ts";
import goldens from "../testing/posthog-parser-goldens.json" with { type: "json" };
import { compile } from "./index.ts";
import { ENV, withScope } from "./testing.ts";

beforeAll(() => loadParser());

type Outcome =
  | "compiled"
  | "rejected"
  | { readonly crash: string; readonly input: string };

const outcome = (input: string): Outcome => {
  const result = compile(input, ENV);
  if (Result.isFailure(result)) {
    const error = result.failure;
    return error instanceof HawkQLError && error.status === 400
      ? "rejected"
      : { crash: String(error), input };
  }
  const problem = checkLakeQuery(withScope(result.success.sql));
  return problem === undefined
    ? "compiled"
    : { crash: `lake: ${problem}`, input };
};

const pick = <Item>(random: () => number, items: readonly Item[]): Item => {
  const item = items[Math.floor(random() * items.length)];
  if (item === undefined) {
    throw new Error("empty pool");
  }
  return item;
};

const generator = (seed: number) => {
  let state = seed;
  const random = () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
  const leaf = () =>
    pick(random, [
      "event",
      "timestamp",
      "distinct_id",
      "person_id",
      "$group_0",
      "$session_id",
      "properties.$browser",
      "properties.plan",
      "properties.a.b",
      "'a'",
      "1",
      "2.5",
      "null",
      "true",
      "now()",
      "e.event",
      "uuid",
    ]);
  const value = (depth: number): string => {
    if (depth <= 0) {
      return leaf();
    }
    const inner = () => value(depth - 1);
    return pick(random, [
      () => leaf(),
      () =>
        `${inner()} ${pick(random, ["=", "!=", "<", ">=", "like", "not like", "ilike"])} ${inner()}`,
      () => `${inner()} ${pick(random, ["+", "-", "*", "/", "||"])} ${inner()}`,
      () => `${inner()} ${pick(random, ["and", "or"])} ${inner()}`,
      () => `not ${inner()}`,
      () => `${inner()} is ${pick(random, ["", "not "])}null`,
      () =>
        `${inner()} ${pick(random, ["in", "not in"])} (${inner()}, ${inner()}, null)`,
      () => `${inner()} between ${inner()} and ${inner()}`,
      () =>
        `${pick(random, ["toString", "toFloat", "toInt", "toDate", "toStartOfDay", "lower", "length", "isNull", "toStartOfWeek", "round", "floor", "notEmpty", "toBool", "assumeNotNull", "toUnixTimestamp", "toHour", "toDayOfWeek", "toYYYYMM", "toStartOfFiveMinutes", "median", "quantile(0.9)", "countDistinct"])}(${inner()})`,
      () =>
        `${pick(random, ["ifNull", "coalesce", "concat", "replaceAll", "startsWith", "nullIf", "greatest", "least", "uniqIf", "medianIf", "quantileIf(0.9)"])}(${inner()}, ${inner()}${random() < 0.3 ? `, ${inner()}` : ""})`,
      () => `if(${inner()}, ${inner()}, ${inner()})`,
      () => `case when ${inner()} then ${inner()} else ${inner()} end`,
      () =>
        `${pick(random, ["count", "sum", "avg", "min", "max", "uniq", "any", "countIf"])}(${inner()})`,
      () => `argMax(${inner()}, ${inner()})`,
      () => `argMaxIf(${inner()}, ${inner()}, ${inner()})`,
      () =>
        `dateDiff('${pick(random, ["second", "hour", "day", "week", "month"])}', ${inner()}, ${inner()})`,
      () =>
        `dateTrunc('${pick(random, ["minute", "hour", "day", "week"])}', ${inner()})`,
      () =>
        `toStartOfInterval(${inner()}, interval ${pick(random, ["1 day", "15 minute"])})`,
      () => `formatDateTime(${inner()}, '%Y %M %i %%')`,
      () => `properties['${pick(random, ["plan", "$browser", "it''s"])}']`,
      () =>
        `cast(${inner()} as ${pick(random, ["String", "Int64", "Float64", "Date", "DateTime"])})`,
      () =>
        `${inner()} - interval ${Math.floor(random() * 30)} ${pick(random, ["day", "hour", "week", "month"])}`,
      () => `(select count() from events where ${inner()})`,
      () => `${inner()} in (select distinct_id from events)`,
    ])();
  };
  return () => {
    const columns = Array.from(
      { length: 1 + Math.floor(random() * 3) },
      (_unused, index) =>
        random() < 0.4 ? `${value(2)} as c${index}` : value(2),
    );
    const from = pick(random, [
      "events",
      "events e",
      "events e join events f on e.uuid = f.uuid",
      "events e left join (select distinct_id, count() as n from events group by distinct_id) s on e.distinct_id = s.distinct_id",
      "(select event, timestamp, properties from events) e",
    ]);
    const where = random() < 0.6 ? ` where ${value(2)}` : "";
    const group = random() < 0.4 ? ` group by ${value(1)}` : "";
    const order =
      random() < 0.4
        ? ` order by ${value(1)} ${pick(random, ["asc", "desc"])}`
        : "";
    const limit =
      random() < 0.3 ? ` limit ${Math.floor(random() * 20_000)}` : "";
    const distinct = random() < 0.1 ? "distinct " : "";
    return `select ${distinct}${columns.join(", ")} from ${from}${where}${group}${order}${limit}`;
  };
};

describe("compile never crashes and never prints SQL the lake checker refuses", () => {
  it("over every PostHog parser test input", () => {
    const crashes = goldens.cases
      .map((golden) => outcome(golden.input))
      .filter((item) => typeof item !== "string");
    expect(crashes).toEqual([]);
  });

  it("over generated queries", () => {
    const next = generator(20_261_215);
    const results = Array.from({ length: 10_000 }, () => outcome(next()));
    expect(results.filter((item) => typeof item !== "string")).toEqual([]);
    expect(
      results.filter((item) => item === "compiled").length,
    ).toBeGreaterThan(150);
  }, 30_000);
});
