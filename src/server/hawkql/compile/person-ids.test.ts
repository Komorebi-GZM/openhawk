import { expect, it } from "@effect/vitest";

import { compiled, rejection, sqlOf } from "./testing.ts";

const PERSON = "af061de7-58aa-50ee-8f2c-8010440c77ef";
const OTHER = "92794869-c8d7-517e-b7a6-1b67d21a52bc";
const env = {
  personKeys: new Map([
    [PERSON, "ada"],
    [OTHER, OTHER],
  ]),
};

it.each([
  [`person_id = '${PERSON}'`, `"person_key" = 'ada'`],
  [`'${PERSON.toUpperCase()}' != person_id`, `('ada' != "t1"."person_key")`],
  [`person.id = '${OTHER}'`, `"person_key" = '${OTHER}'`],
  [
    `person_id in ('${PERSON}', '${OTHER}')`,
    `"person_key" IN ('ada', '${OTHER}')`,
  ],
])("looks a person up by the key events are stored under: %s", (where, sql) => {
  const query = `select count() from events where ${where}`;
  expect(sqlOf(query, env)).toContain(sql);
});

it("follows person_id through subqueries, CTEs and UNION ALL", () => {
  const query = `with p as (select any(person_id) as who from events group by event)
    select who from (select who from p union all select toString(person_id) from events)
    where who = '${PERSON}'`;
  const { personColumns, personIds } = compiled(query, env);
  expect(personColumns).toEqual([0]);
  expect(personIds).toEqual([PERSON]);
});

it.each([
  ["select event, person_id from events limit 10001", [1]],
  [
    "select b.person_id from events a left join events b on a.person_id = b.person_id",
    [0],
  ],
  ["select nullIf(a.person_id, a.person_id), event from events a", [0]],
  ["select person_id::String, person_id is null from events", [0]],
  ["select lag(person_id) over (order by timestamp) from events", [0]],
  ["select if(event = 'paid', person_id, null) from events", [0]],
  ["select case when event = 'paid' then person_id end from events", [0]],
  ["select count(distinct person_id), uniq(person_id) from events", []],
])("knows which columns hold people: %s", (query, columns) => {
  expect(compiled(query).personColumns).toEqual(columns);
});

it.each([
  "select count(distinct if(event = 'paid', person_id, null)) from events",
  "select uniqIf(person_id, event = 'paid') from events",
  "select person_id, count() from events group by person_id order by person_id",
  "select argMax(person_id, timestamp) from events",
  "select row_number() over (partition by person_id order by timestamp) from events",
  "select a.person_id from events a left join events b on a.person_id = b.person_id",
  "select count() from events where person_id in (select person_id from events)",
  "select count() from events where person_id is not null",
])("still answers %s", (query) => {
  expect(compiled(query).personIds).toEqual([]);
});

it.each([
  "select count() from events where person_id = 'ada'",
  "select count() from events where person_id in ('ada')",
  "select count() from events where person_id = distinct_id",
  "select count() from events where person_id in (select distinct_id from events)",
  "select count() from events where distinct_id in (select person_id from events)",
  "select if(event = 'paid', person_id, '') from events",
  "select coalesce(person_id, distinct_id) from events",
  "select nullIf(person_id, 'ada') from events",
  "select lag(person_id, 1, 'ada') over (order by timestamp) from events",
  "select person_id from events union all select distinct_id from events",
])("refuses to compare or mix person_id with other text: %s", (query) => {
  expect(rejection(query)).toBe("type_mismatch");
});

it.each([
  "select max(person_id) from events",
  "select case 'ada' when person_id then 1 else 0 end from events",
  "select case person_id when 'ada' then 1 else 0 end from events",
  `select '${PERSON}' in (person_id) from events`,
  "select concat('p-', person_id) from events",
  "select count() from events where person_id like '1%'",
  "select count() from events where person_id > '1'",
  "select groupArray(person_id) from events",
  "select [person_id] from events",
  "select argMax(event, person_id) from events",
  "select length(who) from (select person_id as who from events)",
])("refuses a use that would show or read the stored key: %s", (query) => {
  expect(rejection(query)).toBe("unsupported_syntax");
});
