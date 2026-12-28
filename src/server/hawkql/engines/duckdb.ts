import { internal, invalidQuery } from "../errors.ts";
import { stringLiteral } from "../literal.ts";
import type { Engine, Spelling } from "../printer.ts";

const SAME =
  "isnan translate count sum avg min max bool_and bool_or median array_agg string_agg row_number rank dense_rank lag lead coalesce nullif greatest least lower length substr concat replace starts_with ends_with strpos left right trim ltrim md5 abs round floor ceil trunc now date_trunc date_part";

const RENAMED =
  "array_length:len array_of:list_value array_split:str_split array_text:array_to_string array_has:list_contains array_position:list_position array_sort:list_sort array_reverse:list_reverse array_slice:list_slice last_ordered:last date_bin:time_bucket regex_match:regexp_matches";

const QUOTED = /^'(?<text>(?:''|[^'])*)'$/u;
const INDEX = /^-?\d+$/u;

const jsonPath = (keys: readonly string[]): string => {
  const steps = keys.map((key) => {
    const quoted = QUOTED.exec(key);
    if (quoted !== null) {
      const name = (quoted.groups?.["text"] ?? "").replaceAll("''", "'");
      return `."${name.replaceAll(/["\\]/gu, String.raw`\$&`).replaceAll("'", "''")}"`;
    }
    if (INDEX.test(key)) {
      return `[${key}]`;
    }
    throw internal("refusing to print a JSON path that isn't constant");
  });
  return `'$${steps.join("")}'`;
};

const json =
  (wrap: (value: string, path: string) => string) =>
  ([value = "", ...keys]: readonly string[]) =>
    `list_transform([TRY_CAST(${value} AS JSON)], lambda doc: ${wrap("doc", jsonPath(keys))})[1]`;

const typed = (types: string, cast: string) =>
  json(
    (value, path) =>
      `(CASE WHEN json_type(${value}, ${path}) IN (${types}) THEN CAST(json_extract_string(${value}, ${path}) AS ${cast}) END)`,
  );

const jsonNumber = (read: (type: string, text: string) => string) =>
  json((value, path) =>
    read(
      `json_type(${value}, ${path})`,
      `json_extract_string(${value}, ${path})`,
    ),
  );

const OFFSET = /[+-](?<hours>\d\d)(?::?(?<minutes>\d\d))?$/u;

const SPELLED: Readonly<Record<string, Spelling>> = {
  upper: ([value = ""]) => `upper(replace(${value}, 'ß', 'ss'))`,
  json_text: json((value, path) => `json_extract_string(${value}, ${path})`),
  json_string: typed("'VARCHAR'", "VARCHAR"),
  json_int: jsonNumber((type, text) => {
    const double = `TRY_CAST(${text} AS DOUBLE)`;
    return `(CASE WHEN ${type} IN ('BIGINT', 'UBIGINT') OR (${type} = 'VARCHAR' AND regexp_full_match(${text}, '[+-]?[0-9]+')) THEN TRY_CAST(${text} AS BIGINT) WHEN ${type} = 'DOUBLE' AND ${double} = trunc(${double}) THEN TRY_CAST(${double} AS BIGINT) END)`;
  }),
  json_float: jsonNumber(
    (type, text) =>
      `(CASE WHEN ${type} IN ('BIGINT', 'UBIGINT', 'DOUBLE') OR (${type} = 'VARCHAR' AND NOT regexp_matches(${text}, '[\\s_]')) THEN TRY_CAST(${text} AS DOUBLE) END)`,
  ),
  json_bool: typed("'BOOLEAN'", "BOOLEAN"),
  json_array: json((value, path) => {
    const length = `CAST(json_array_length(${value}, ${path}) AS BIGINT)`;
    const element = `json_extract(${value}, concat(${path}, '[', i, ']'))`;
    const items = `list_transform(range(${length}), lambda i: CAST(${element} AS VARCHAR))`;
    return `(CASE WHEN json_type(${value}, ${path}) = 'ARRAY' THEN ${items} END)`;
  }),
  format_time: ([value = "", format = ""]) =>
    `strftime(${value}, ${format.replaceAll(/%(?:%|\.6f)/gu, (code) => (code === "%%" ? code : ".%f"))})`,
  regexp_replace: ([value = "", pattern = "", replacement = "", ...flags]) =>
    `regexp_replace(${[value, pattern, replacement.replaceAll(/\$\{?(?<group>\d)\}?/gu, String.raw`\$<group>`), ...flags].join(", ")})`,
  array_distinct: ([value = ""]) =>
    `list_filter(${value}, lambda item, place: list_position(${value}, item) = place)`,
  read_once: ([value = ""]) => value,
  int_div: ([left = "", right = ""]) => `(${left} // ${right})`,
  json_has: ([value = "", ...keys]) =>
    `(CASE WHEN ${value} IS NOT NULL THEN coalesce(json_exists(TRY_CAST(${value} AS JSON), ${jsonPath(keys)}), false) END)`,
  time_of_epoch: ([value = ""]) =>
    `make_timestamp(CAST(${value} AS BIGINT) * 1000000)`,
  time_of_micros: ([value = ""]) => `make_timestamp(${value})`,
  time_with_offset: ([value = ""]) =>
    `timezone('UTC', CAST(${value} AS TIMESTAMPTZ))`,
  change_zone: ([value = "", from = "", to = ""]) =>
    `timezone(${to}, timezone(${from}, ${value}))`,
  decode: ([value = ""]) => `decode(unhex(${value}))`,
  encode: ([value = "", encoding = ""]) => {
    if (encoding !== "'hex'") {
      throw internal("refusing to print an encoding");
    }
    return `lower(hex(${value}))`;
  },
};

export const duckDb = (tables: Engine["tables"]): Engine => ({
  functions: new Map<string, Spelling>([
    ...SAME.split(" ").map((name): [string, Spelling] => [name, name]),
    ...RENAMED.split(" ").map((entry): [string, Spelling] => {
      const [ours = "", theirs = ""] = entry.split(":");
      return [ours, theirs];
    }),
    ...Object.entries(SPELLED),
  ]),
  types: new Set("BIGINT DOUBLE VARCHAR BOOLEAN TIMESTAMP DATE".split(" ")),
  tables,
  maxSqlBytes: 1_000_000,
  maxScopedBytes: 1_000_000,
  accepts: () => true,
  omitConstantAggregateOrder: true,
  groupsOrderColumns: true,
  rightOperand: ({ op, left, right }, value) => {
    if (op.endsWith("like")) {
      return String.raw`${value} ESCAPE '\'`;
    }
    if (op !== "%") {
      return value;
    }
    const dividend = left.kind === "negate" ? left.expr : left;
    if (
      dividend.kind === "constant" &&
      typeof dividend.value === "bigint" &&
      right.kind === "constant" &&
      right.value === 0n
    ) {
      throw invalidQuery(
        "division_by_zero",
        "Division by zero in integer remainder.",
      );
    }
    return `nullif(${value}, 0)`;
  },
  timestampLiteral: (value) => {
    const fraction = /\.(?<digits>\d{7,})/u.exec(value);
    const whole = fraction === null ? value : value.replace(fraction[0], "");
    const text = stringLiteral(whole);
    const offset = OFFSET.exec(whole.slice(10))?.groups;
    if (
      offset !== undefined &&
      (Number(offset["hours"]) > 23 || Number(offset["minutes"] ?? 0) > 59)
    ) {
      throw invalidQuery("invalid_date", "Invalid timestamp offset.");
    }
    const instant =
      offset === undefined
        ? `CAST(${text} AS TIMESTAMP)`
        : `timezone('UTC', CAST(${text} AS TIMESTAMPTZ))`;
    if (fraction === null) {
      return instant;
    }
    const nanos = (fraction.groups?.["digits"] ?? "")
      .slice(0, 9)
      .padEnd(9, "0");
    return `make_timestamp_ns(epoch_ns(${instant}) + ${nanos})`;
  },
  literal: (value, printed) => {
    if (typeof value === "string") {
      return `'${value.replaceAll("'", "''")}'`;
    }
    if (typeof value === "bigint") {
      return `CAST(${printed} AS BIGINT)`;
    }
    return typeof value === "number" ? `CAST(${printed} AS DOUBLE)` : printed;
  },
});
