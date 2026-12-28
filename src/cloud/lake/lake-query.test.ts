import { beforeAll, describe, expect, it } from "@effect/vitest";

import { loadParser } from "../sql/check-query.ts";
import { checkLakeQuery } from "./lake-query.ts";

beforeAll(() => loadParser());

describe("checkLakeQuery", () => {
  it.each([
    "select count(*) from events",
    "select event, count(*) from events where timestamp > now() - interval '1 day' group by event order by 2 desc",
    "select json_get_str(properties, '$browser') as browser from events",
    "select * from events where event = '$pageview'",
    "select 'it''s' as quoted, \"event\" from events",
    "with t as (select * from events) select * from t",
    "with a as (select * from events), b as (select * from a) select count(*) from b",
    "select extract(hour from timestamp), substring(event from 1 for 3) from events",
    "select distinct_id, row_number() over (partition by distinct_id order by timestamp) from events",
    "select * from events e join (select distinct_id from events where event = 'signup') s on s.distinct_id = e.distinct_id",
    "(select event from events) union all (select event from events)",
    "select sum(x) / sum(y) as rate from events having not isnan(sum(x) / sum(y))",
    "select 1;",
  ])("allows %s", (query) => {
    expect(checkLakeQuery(query)).toBeUndefined();
  });

  it.each([
    ["select * from openhawk.events", "Only the project's tables"],
    ["select * from public.events", "Only the project's tables"],
    ["select * from persons", "Only the project's tables"],
    ["select * from information_schema.tables", "Only the project's tables"],
    ["select * from cat.openhawk.events", "Only the project's tables"],
    ["select 1; select 2", "one statement"],
    ["delete from events", "Only a SELECT"],
    ["with events as (select 1) select * from events", "can't be named events"],
    ["with Events as (select 1) select * from events", "can't be named events"],
    [
      "select * from (with events as (select 1 as x) select * from events) t",
      "can't be named events",
    ],
    [
      "with recursive n(i) as (select 1 union all select i + 1 from n where i < 3) select * from n",
      "RECURSIVE",
    ],
    [
      "select * from (with recursive n(i) as (select 1 union all select i + 1 from n where i < 3) select * from n) t",
      "RECURSIVE",
    ],
    [
      "select 1 from events union all (with recursive n(i) as (select 1 union all select i + 1 from n where i < 3) select i from n)",
      "RECURSIVE",
    ],
    ["select read_parquet('s3://bucket/x.parquet')", "isn't allowed"],
    ["select * from read_parquet('s3://bucket/x.parquet')", "isn't allowed"],
    ["select pg_catalog.pg_sleep(1) from events", "isn't allowed"],
    ["select other.lower(event) from events", "isn't allowed"],
    ["select 1 /* /* */ from openhawk.events -- */", "/*"],
    ["select 1 from events -- comment", "--"],
    ["select $$ $$ from events", "$"],
    [String.raw`select 'a\' from events`, "Backslashes"],
    [String.raw`select e'\'' from events`, "Backslashes"],
    ["select `event` from events", "`"],
    ["select 1 # 2 from events", "#"],
    ["select 'open from events", "isn't closed"],
    ['select "open from events', "isn't closed"],
    ["", "empty"],
  ])("rejects %s", (query, reason) => {
    expect(checkLakeQuery(query)).toContain(reason);
  });

  it("allows what it rejects outside quotes inside them", () => {
    expect(
      checkLakeQuery("select '-- /* $1 # `x` */' as text from events"),
    ).toBeUndefined();
  });
});
