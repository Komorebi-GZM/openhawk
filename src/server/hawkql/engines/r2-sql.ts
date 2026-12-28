import { checkLakeQuery } from "../../../cloud/lake/lake-query.ts";
import { LAKE_EVENTS } from "../../../cloud/lake/lake.ts";
import { r2SqlRejection } from "../../../cloud/lake/reads/r2-sql-rules.ts";
import { IDENTITY_BUILD_RELATION } from "../../storage/identity-build-rows.ts";
import type { Engine, Spelling } from "../printer.ts";

const SPELLINGS =
  "count sum avg min max approx_distinct approx_percentile_cont approx_median median stddev variance bool_and bool_or array_agg string_agg row_number rank dense_rank percent_rank cume_dist ntile lag lead first_value last_value nth_value coalesce nullif isnan greatest least lower upper length char_length substr concat concat_ws trim btrim ltrim rtrim replace translate split_part starts_with ends_with strpos left right rpad md5 abs round floor ceil trunc power sqrt ln log log10 now date_trunc date_part date_bin to_timestamp to_timestamp_millis to_timestamp_seconds to_date from_unixtime time_of_epoch:to_timestamp_seconds time_of_micros:to_timestamp_micros encode decode json_text:json_as_text json_string:json_get_str json_int:json_get_int json_float:json_get_float json_array:json_get_array json_has:json_contains regex_match:regexp_like regexp_replace array_length:cardinality format_time:to_char last_ordered:last_value array_of:make_array array_split:string_to_array array_text:array_to_string array_has array_position array_sort array_reverse array_distinct array_slice";

export const R2_SQL: Engine = {
  functions: new Map<string, Spelling>([
    ...SPELLINGS.split(" ").map((entry): [string, string] => {
      const [ours = "", theirs = ours] = entry.split(":");
      return [ours, theirs];
    }),
    [
      "json_bool",
      (args) =>
        `(CASE WHEN json_get_str(${args.join(", ")}) IS NULL THEN json_get_bool(${args.join(", ")}) END)`,
    ],
    ["time_with_offset", ([value = ""]) => `CAST(${value} AS TIMESTAMP)`],
    [
      "change_zone",
      ([value = "", from = "", to = ""]) =>
        `to_local_time((${value} AT TIME ZONE ${from}) AT TIME ZONE ${to})`,
    ],
    ["read_once", ([value = ""]) => value],
    ["int_div", ([left, right]) => `(${left ?? ""} / ${right ?? ""})`],
  ]),
  types: new Set("BIGINT DOUBLE VARCHAR BOOLEAN TIMESTAMP DATE".split(" ")),
  maxRows: 10_000n,
  tables: { events: LAKE_EVENTS, identityBuilds: IDENTITY_BUILD_RELATION },
  readsEarly: true,
  namesLeaveOutCasts: true,
  maxSqlBytes: 1_000_000,
  maxScopedBytes: 1_000_000,
  filtersBelowAggregates: true,
  accepts: (sql) => r2SqlRejection(sql) === undefined,
  check: (sql, scopes) => checkLakeQuery(sql, "compiled", scopes),
};
