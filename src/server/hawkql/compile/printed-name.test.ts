import { describe, expect, it } from "@effect/vitest";

import { outputNames } from "./select-parts.ts";
import { compiled, sqlOf } from "./testing.ts";

const nameOf = (column: string, timezone = "UTC") =>
  outputNames(
    compiled(`select ${column} from events`, { timezone }).columns,
  ).at(-1);

describe("a column without an alias has PostHog's name", () => {
  it.each([
    ["event", "event"],
    ["length(event)", "length(event)"],
    ["count(distinct event)", "count(DISTINCT event)"],
    ["1.5", "1.5"],
    ["2.0", "2.0"],
    ["1e200", "1e+200"],
    ["1e16", "1e+16"],
    ["0.00001", "1e-05"],
    ["null", "NULL"],
    ["true", "true"],
    [String.raw`'it\'s'`, String.raw`'it\'s'`],
    ["event like 'a%'", "like(event, 'a%')"],
    ["-length(event)", "minus(0, length(event))"],
    ["event is not null", "notEquals(event, NULL)"],
    ["event is null", "equals(event, NULL)"],
    ["['a', event]", "['a', event]"],
    ["event || '-' || distinct_id", "concat(event, '-', distinct_id)"],
    ["event || concat('a', 'b')", "concat(event, 'a', 'b')"],
    ["event !~ 'a'", "not(match(event, 'a'))"],
    ["event =~* 'a'", "match(event, concat('(?i)', 'a'))"],
    ["event !~* 'a'", "not(match(event, concat('(?i)', 'a')))"],
    ["event is distinct from 'a'", "event IS DISTINCT FROM 'a'"],
    ["event is not distinct from 'a'", "event IS NOT DISTINCT FROM 'a'"],
    ["event ?? 'a'", "ifNull(event, 'a')"],
    [
      "true and (event = 'a' and event = 'b')",
      "and(true, equals(event, 'a'), equals(event, 'b'))",
    ],
    [
      "event = 'a' and and(event = 'b', true)",
      "and(equals(event, 'a'), and(equals(event, 'b'), true))",
    ],
    [
      "and(event = 'a', true) and true",
      "and(and(equals(event, 'a'), true), true)",
    ],
    ["or(event = 'a', true) or true", "or(or(equals(event, 'a'), true), true)"],
    ["-0.0", "-0.0"],
    ["length(event) between 1 and 3", "length(event) BETWEEN 1 AND 3"],
    ["length(event) not between 1 and 3", "length(event) NOT BETWEEN 1 AND 3"],
    ["event in ('a', 'b')", "in(event, tuple('a', 'b'))"],
    ["event not in ['a', 'b']", "notIn(event, ['a', 'b'])"],
    ["event in ('a')", "in(event, 'a')"],
    ["case when event = 'a' then 1 else 2 end", "if(equals(event, 'a'), 1, 2)"],
    ["case when event = 'a' then 1 end", "if(equals(event, 'a'), 1, NULL)"],
    ["event = 'a' ? 1 : 2", "if(equals(event, 'a'), 1, 2)"],
    [
      "case when event = 'a' then 1 when event = 'b' then 2 end",
      "multiIf(equals(event, 'a'), 1, equals(event, 'b'), 2, NULL)",
    ],
    [
      "case event when 'a' then 1 else 2 end",
      "_caseWithExpression(event, 'a', 1, 2)",
    ],
    ["cast(length(event) as String)", "toString(length(event))"],
    ["event::int", "toInt64(event)"],
    ["event::float", "toFloat64(event)"],
    ["length(event)::bool", "accurateCastOrNull(length(event), 'Bool')"],
    ["timestamp::date", "toDate(timestamp)"],
    ["toInt64(event)", "toInt(event)"],
    ["timestamp - interval 2 day", "minus(timestamp, toIntervalDay(2))"],
    ["timestamp - interval '3 weeks'", "minus(timestamp, toIntervalWeek(3))"],
    ["splitByChar(',', event)[1]", "splitByChar(',', event)[1]"],
    ["properties['a b']", "properties.`a b`"],
    ["properties.a['b']", "properties.a.b"],
    ["properties.a.b", "a__b"],
    ["count() over ()", "count() OVER ()"],
    [
      "row_number() over (partition by event, distinct_id order by timestamp desc)",
      "row_number() OVER (PARTITION BY event, distinct_id ORDER BY timestamp DESC)",
    ],
    [
      "sum(1) over (order by timestamp rows between 2 preceding and current row)",
      "sum(1) OVER (ORDER BY timestamp ASC ROWS BETWEEN 2 PRECEDING AND CURRENT ROW)",
    ],
    [
      "sum(1) over (order by timestamp rows unbounded preceding)",
      "sum(1) OVER (ORDER BY timestamp ASC ROWS UNBOUNDED PRECEDING)",
    ],
    [
      "lag(event, 1) over (partition by distinct_id order by timestamp)",
      "lagInFrame(toNullable(event), 1) OVER (PARTITION BY distinct_id ORDER BY timestamp ASC ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)",
    ],
    ["length(event) as total", "total"],
  ])("%s", (column, name) => {
    expect(nameOf(column)).toBe(name);
  });

  it("with the project's timezone in a cast to a time", () => {
    expect(nameOf("event::timestamp", "Europe/Paris")).toBe(
      "toDateTime(event, 'Europe/Paris')",
    );
  });

  it("or its position when it holds a subquery", () => {
    expect(nameOf("event, event in (select event from events)")).toBe(
      "column_2",
    );
  });
});

it("a nested property is found in a subquery under both names", () => {
  const inner = "(select properties.a.b from events)";
  expect(sqlOf(`select b from ${inner}`)).toBe(
    sqlOf(`select a__b from ${inner}`),
  );
});

it.each([
  ["select e.person_id from events e", ["e.person_id"]],
  ["select events.person_id from events", ["events.person_id"]],
  ["select person_id from events", ["person_id"]],
  ["select e.person.id, e.event from events e", ["e.person.id", "event"]],
  ["select person.id from events", ["person.id"]],
  ["select * from (select person.id from events)", ["id"]],
  ["select e.$group_0, e.$group_3 from events e", ["e.$group_0", "$group_3"]],
  ["select e.person_id as person from events e", ["person"]],
  ["select e.person_id as `a b`, `a b` from events e", ["a b", "a b"]],
  ["select e.person.id as `50%`, `50%` from events e", ["50%", "50%"]],
  [
    "select e.$group_0 as `a b`, `a b` from events e order by `a b`",
    ["a b", "a b"],
  ],
  [
    "with p as (select e.person_id as `a b` from events e) select `a b` from p",
    ["a b"],
  ],
  [
    "select p.`a b` from (select e.person_id as `a b` from events e) p group by p.`a b`",
    ["a b"],
  ],
  ["select * from (select e.person_id as `a b` from events e)", ["a b"]],
  [
    "select e.person_id as `a b` from events e union all select person_id from events",
    ["a b"],
  ],
  ["select person_id from (select e.person_id from events e)", ["person_id"]],
  [
    "select p.person_id from (select e.person_id from events e) p",
    ["person_id"],
  ],
  ["select * from (select e.person_id from events e)", ["person_id"]],
  [
    "with p as (select e.person_id from events e) select * from p",
    ["person_id"],
  ],
  [
    "select e.person_id from events e union all select person_id from events",
    ["e.person_id"],
  ],
  [
    "select e.person_id, count() from events e group by e.person_id",
    ["e.person_id", "count()"],
  ],
])("a computed field keeps its written name in %s", (query, names) => {
  expect(outputNames(compiled(query).columns)).toEqual(names);
});
