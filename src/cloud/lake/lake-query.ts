import type { QueryPolicy } from "../sql/check-query.ts";
import { checkQueryWith, parsedSelect } from "../sql/check-query.ts";
import { EVENTS_RELATION } from "./lake.ts";

const LAKE_FUNCTIONS: ReadonlySet<string> = new Set([
  "count",
  "sum",
  "avg",
  "min",
  "max",
  "approx_distinct",
  "approx_percentile_cont",
  "approx_median",
  "median",
  "stddev",
  "variance",
  "bool_and",
  "bool_or",
  "array_agg",
  "string_agg",
  "row_number",
  "rank",
  "dense_rank",
  "percent_rank",
  "cume_dist",
  "ntile",
  "lag",
  "lead",
  "first_value",
  "last_value",
  "nth_value",
  "coalesce",
  "nullif",
  "isnan",
  "greatest",
  "least",
  "lower",
  "upper",
  "length",
  "char_length",
  "chr",
  "substr",
  "substring",
  "concat",
  "concat_ws",
  "trim",
  "btrim",
  "ltrim",
  "rtrim",
  "replace",
  "split_part",
  "translate",
  "starts_with",
  "ends_with",
  "strpos",
  "position",
  "left",
  "right",
  "lpad",
  "rpad",
  "md5",
  "regexp_like",
  "regexp_match",
  "regexp_replace",
  "abs",
  "round",
  "floor",
  "ceil",
  "trunc",
  "power",
  "sqrt",
  "ln",
  "log",
  "log10",
  "now",
  "date_trunc",
  "date_part",
  "extract",
  "date_bin",
  "to_timestamp",
  "to_timestamp_millis",
  "to_timestamp_seconds",
  "to_timestamp_micros",
  "to_local_time",
  "timezone",
  "to_date",
  "to_char",
  "from_unixtime",
  "json_get",
  "json_get_str",
  "json_get_int",
  "json_get_float",
  "json_get_bool",
  "json_get_json",
  "json_as_text",
  "json_contains",
  "json_length",
  "json_get_array",
  "cardinality",
  "make_array",
  "string_to_array",
  "array_to_string",
  "array_has",
  "array_position",
  "array_sort",
  "array_reverse",
  "array_distinct",
  "array_slice",
  "encode",
  "decode",
]);

const lakeFunctionAllowed = (names: readonly string[]): boolean =>
  (names.length === 1 || (names.length === 2 && names[0] === "pg_catalog")) &&
  LAKE_FUNCTIONS.has(names.at(-1) ?? "");

const LAKE_POLICY: QueryPolicy = {
  tables: [EVENTS_RELATION],
  schema: undefined,
  functionAllowed: lakeFunctionAllowed,
  reservedCtes: new Set([
    EVENTS_RELATION,
    "openhawk_identity",
    "openhawk_identity_base",
    "openhawk_identity_delta",
    "openhawk_identity_proof",
    "openhawk_identity_all",
  ]),
};

const OUTSIDE_QUOTES_DENIED = ["\\", "$", "#", "`", "--", "/*", "*/"];

const quotedRunEnd = (text: string, start: number): number | string => {
  const quote = text.charAt(start);
  let end = start + 1;
  while (end < text.length) {
    const char = text.charAt(end);
    if (char === "\\") {
      return "Backslashes aren't allowed in lake queries.";
    }
    if (char === quote && text.charAt(end + 1) !== quote) {
      return end + 1;
    }
    end += char === quote ? 2 : 1;
  }
  return "A quote isn't closed.";
};

const lexicalRejection = (text: string): string | undefined => {
  let index = 0;
  while (index < text.length) {
    const char = text.charAt(index);
    if (char === "'" || char === '"') {
      const end = quotedRunEnd(text, index);
      if (typeof end === "string") {
        return end;
      }
      index = end;
      continue;
    }
    const denied = OUTSIDE_QUOTES_DENIED.find((token) =>
      text.startsWith(token, index),
    );
    if (denied !== undefined) {
      return `${denied} isn't allowed outside quotes in lake queries (no comments, escapes or dollar quoting).`;
    }
    index += 1;
  }
  return undefined;
};

const hasRecursion = (node: unknown): boolean => {
  if (Array.isArray(node)) {
    return node.some((item) => hasRecursion(item));
  }
  if (typeof node !== "object" || node === null) {
    return false;
  }
  const withClause: unknown = Reflect.get(node, "withClause");
  if (
    typeof withClause === "object" &&
    withClause !== null &&
    Reflect.get(withClause, "recursive") === true
  ) {
    return true;
  }
  return Object.values(node).some((value) => hasRecursion(value));
};

const COMPILED_SCOPE = "openhawk_scoped_events";

const SCOPE_SOURCE = /^openhawk_scoped_events_[1-9]\d{0,5}$/u;

const compiledPolicy = (scopes: readonly string[]): QueryPolicy => {
  const tables = [
    COMPILED_SCOPE,
    ...scopes.filter((name) => SCOPE_SOURCE.test(name)),
  ];
  return {
    ...LAKE_POLICY,
    tables,
    reservedCtes: new Set([...LAKE_POLICY.reservedCtes, ...tables]),
  };
};

export const checkLakeQuery = (
  text: string,
  policy: "lake" | "compiled" = "lake",
  scopes: readonly string[] = [],
): string | undefined => {
  const lexical = lexicalRejection(text);
  if (lexical !== undefined) {
    return lexical;
  }
  const rejection = checkQueryWith(
    policy === "lake" ? LAKE_POLICY : compiledPolicy(scopes),
    text,
  );
  if (rejection !== undefined) {
    return rejection;
  }
  return hasRecursion(parsedSelect(text))
    ? "WITH RECURSIVE isn't allowed in lake queries."
    : undefined;
};
