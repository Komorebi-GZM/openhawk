import type { Node } from "../ast-walk.ts";
import { children } from "../ast-walk.ts";
import type { Expr, Relation, Select, SelectQuery, TableRef } from "../ast.ts";
import { parse } from "../parser.ts";
import type {
  Column,
  CompileState,
  RelationInfo,
  TimeWindow,
} from "./context.ts";
import { binary, call, cast, constant, fail, fresh, or } from "./context.ts";
import { HIDDEN_NAMES } from "./hidden.ts";
import type { QueryLowerer } from "./relations.ts";
import type { Ty } from "./types.ts";
import { ty } from "./types.ts";
import { urlDomain, urlPath } from "./urls.ts";

const BOUNCE_SECONDS = 10n;

const PAGE = "event IN ('$pageview', '$screen')";

const UUID_V7 =
  "'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-7[0-9a-fA-F]{3}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'";

const entry = (key: string) =>
  `coalesce(argMin(if(${PAGE}, properties.${key}, NULL), timestamp), argMin(properties.${key}, timestamp))`;

const end = (key: string) =>
  `coalesce(argMax(if(${PAGE}, properties.${key}, NULL), timestamp), argMax(properties.${key}, timestamp))`;

const uniqueOf = (test: string) => `count(DISTINCT if(${test}, uuid, NULL))`;

const START = "$start_timestamp";
const END = "$end_timestamp";
const AUTOCAPTURED = "$has_autocapture";
const PAGES = "page_screen_count";
const BOUNCE = "$is_bounce";
const PAGES_UP_TO = "$page_screen_count_up_to";

const AGGREGATES: ReadonlyMap<string, string> = new Map([
  ["id", "lower($session_id)"],
  ["session_id", "lower($session_id)"],
  ["distinct_id", "argMax(distinct_id, timestamp)"],
  [START, "min(timestamp)"],
  [END, "max(timestamp)"],
  ["$entry_current_url", entry("$current_url")],
  ["$end_current_url", end("$current_url")],
  ["$exit_current_url", end("$current_url")],
  ["$entry_referring_domain", entry("$referring_domain")],
  [
    "$last_external_click_url",
    "argMax(properties.$external_click_url, timestamp)",
  ],
  ["$entry_utm_source", entry("utm_source")],
  ["$entry_utm_campaign", entry("utm_campaign")],
  ["$entry_utm_medium", entry("utm_medium")],
  ["$entry_utm_term", entry("utm_term")],
  ["$entry_utm_content", entry("utm_content")],
  ["$entry_gclid", entry("gclid")],
  ["$entry_gad_source", entry("gad_source")],
  ["$entry_fbclid", entry("fbclid")],
  ["$pageview_count", uniqueOf("event = '$pageview'")],
  ["$autocapture_count", uniqueOf("event = '$autocapture'")],
  ["$screen_count", uniqueOf("event = '$screen'")],
  [AUTOCAPTURED, "max(event = '$autocapture')"],
]);

const URL_PARTS: ReadonlyMap<
  string,
  readonly [part: (url: Expr) => Expr, from: string]
> = new Map([
  ["$entry_pathname", [urlPath, "$entry_current_url"]],
  ["$entry_hostname", [urlDomain, "$entry_current_url"]],
  ["$end_pathname", [urlPath, "$end_current_url"]],
  ["$end_hostname", [urlDomain, "$end_current_url"]],
  ["$exit_pathname", [urlPath, "$end_current_url"]],
]);

const HELPERS: ReadonlyMap<string, string> = new Map([[PAGES, uniqueOf(PAGE)]]);

const NEEDS: ReadonlyMap<string, readonly string[]> = new Map<
  string,
  readonly string[]
>([
  ["$session_duration", [START, END]],
  ["duration", [START, END]],
  [BOUNCE, [START, END, AUTOCAPTURED, PAGES]],
  [PAGES_UP_TO, [PAGES]],
  ...[...URL_PARTS].map(([name, [, from]]) => [name, [from]] as const),
]);

const COMPUTED = ["$session_duration", "duration", BOUNCE, PAGES_UP_TO];

const SESSIONS_COLUMNS: readonly string[] = [
  ...[...AGGREGATES.keys()].flatMap((name) =>
    [
      name,
      [...URL_PARTS].flatMap(([part, [, from]]) =>
        from === name ? [part] : [],
      ),
    ].flat(),
  ),
  ...COMPUTED,
];

const NON_NULL: ReadonlySet<string> = new Set([
  "id",
  "session_id",
  "distinct_id",
  START,
  END,
  AUTOCAPTURED,
]);

const NOT_IN_STAR: ReadonlySet<string> = new Set([
  "id",
  "duration",
  "$exit_current_url",
  "$exit_pathname",
  "$entry_gclid",
  "$entry_gad_source",
  AUTOCAPTURED,
  PAGES_UP_TO,
]);

const UNSERVED_SESSIONS_FIELDS: ReadonlySet<string> = new Set([
  "team_id",
  "session_id_v7",
  "session_timestamp",
  "max_inserted_at",
  "$urls",
  "$num_uniq_urls",
  "$entry_has_gclid",
  "$entry_has_fbclid",
  "$entry_channel_type_properties",
  "$channel_type",
  "$hosts",
  "$emails",
  "$has_replay_events",
]);

type Mentioned = ReadonlySet<string> | "all";

export const mentionedNames = (roots: readonly Node[]): Mentioned => {
  const names = new Set<string>();
  const stack = [...roots];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (
      node.kind === "select" &&
      node.columns.some((column) => column.kind === "star")
    ) {
      return "all";
    }
    if (node.kind === "field") {
      for (const name of node.chain) {
        names.add(name);
      }
    }
    stack.push(...children(node));
  }
  return names;
};

const ref = (relation: string, name: string): Expr => ({
  kind: "columnRef",
  relation,
  name,
});

const epochSeconds = (value: Expr): Expr =>
  cast(call("floor", call("date_part", constant("epoch"), value)), "BIGINT");

const instant = (ms: number) => `'${new Date(ms).toISOString()}'`;

const windowTerms = (window: TimeWindow): string[] => [
  ...(window.lower === undefined
    ? []
    : [`timestamp >= toDateTime(${instant(window.lower)})`]),
  ...(window.upper === undefined
    ? []
    : [`timestamp <= toDateTime(${instant(window.upper)})`]),
];

const asStored = (query: SelectQuery): SelectQuery =>
  query.kind === "select" && query.from?.kind === "table"
    ? { ...query, from: { ...query.from, stored: true } }
    : query;

const definitionOf = (
  exposed: readonly string[],
  helpers: readonly string[],
  window: TimeWindow,
) =>
  parse(
    `SELECT ${[
      ...exposed.map((name) => [name, AGGREGATES.get(name) ?? ""] as const),
      ...helpers.map((name) => [name, HELPERS.get(name) ?? ""] as const),
    ]
      .map(([name, expr]) => `${expr} AS \`${name}\``)
      .join(", ")}
    FROM events
    WHERE ${[`match($session_id, ${UUID_V7})`, ...windowTerms(window)].join(" AND ")}
    GROUP BY lower($session_id)`,
  );

interface Output {
  readonly label: string;
  readonly expr: Expr;
  readonly type: Ty;
}

const columnNamed = (columns: readonly Column[], label: string): Column =>
  columns.find((column) => column.label === label) ??
  fail("syntax_error", `sessions has no ${label}.`);

const columnOf = (output: Output, index: number): Column => {
  const column = {
    internal: `s${index}`,
    ty: output.type,
    label: output.label,
  };
  return NOT_IN_STAR.has(output.label) ? { ...column, star: false } : column;
};

export const lowerSessions = (
  state: CompileState,
  table: TableRef,
  lowerQuery: QueryLowerer,
): { readonly relation: Relation; readonly infos: readonly RelationInfo[] } => {
  const { mentioned } = state;
  const wanted = SESSIONS_COLUMNS.filter(
    (name) => mentioned === "all" || mentioned.has(name),
  );
  const needed = new Set([
    "session_id",
    ...wanted,
    ...wanted.flatMap((name) => NEEDS.get(name) ?? []),
  ]);
  const aggregates = [...AGGREGATES.keys()].filter((name) => needed.has(name));
  const helpers = [...HELPERS.keys()].filter((name) => needed.has(name));
  const inner = lowerQuery(
    asStored(
      definitionOf(aggregates, helpers, state.sessionWindows.get(table) ?? {}),
    ),
    undefined,
    new Map(),
    true,
  );
  const source = fresh(state, "t");
  const internal = fresh(state, "t");
  const at = (label: string) =>
    ref(source, columnNamed(inner.columns, label).internal);
  const duration = (): Expr =>
    binary("-", epochSeconds(at(END)), epochSeconds(at(START)));
  const bounce = (): Expr => ({
    kind: "case",
    whens: [
      {
        condition: binary("=", at(PAGES), constant(0n)),
        result: constant(null),
      },
    ],
    otherwise: {
      kind: "not",
      expr: or(
        binary(">=", at(PAGES), constant(2n)),
        at(AUTOCAPTURED),
        binary(">=", duration(), constant(BOUNCE_SECONDS)),
      ),
    },
  });
  const pagesUpTo = (): Expr => ({
    kind: "case",
    whens: [
      {
        condition: binary(">=", at(PAGES), constant(2n)),
        result: constant(2n),
      },
    ],
    otherwise: at(PAGES),
  });
  const computed: readonly (readonly [string, () => Expr, Ty])[] = [
    ["$session_duration", duration, ty("integer")],
    ["duration", duration, ty("integer")],
    [BOUNCE, bounce, ty("boolean", true)],
    [PAGES_UP_TO, pagesUpTo, ty("integer")],
    ...[...URL_PARTS].map(
      ([name, [part, from]]) =>
        [name, () => part(at(from)), ty("string", true)] as const,
    ),
  ];
  const outputs: readonly Output[] = [
    ...aggregates
      .filter((name) => wanted.includes(name) || name === "session_id")
      .map((name) => {
        const { ty: type } = columnNamed(inner.columns, name);
        return {
          label: name,
          expr: at(name),
          type: { ...type, nullable: !NON_NULL.has(name) && type.nullable },
        };
      }),
    ...computed
      .filter(([label]) => wanted.includes(label))
      .map(([label, build, type]) => ({ label, expr: build(), type })),
  ].toSorted(
    (left, right) =>
      SESSIONS_COLUMNS.indexOf(left.label) -
      SESSIONS_COLUMNS.indexOf(right.label),
  );
  const wrapper: Select = {
    kind: "select",
    ctes: [],
    distinct: false,
    columns: [
      ...outputs.map((output, index): Expr => ({
        kind: "alias",
        expr: output.expr,
        alias: `s${index}`,
      })),
      ...HIDDEN_NAMES.map((name): Expr => ({
        kind: "hidden",
        name,
        expr: ref(source, name),
      })),
    ],
    from: { kind: "subqueryRelation", query: inner.query, alias: source },
    orderBy: [],
  };
  return {
    relation: { kind: "subqueryRelation", query: wrapper, alias: internal },
    infos: [
      {
        name: table.alias ?? "sessions",
        alias: internal,
        columns: outputs.map((output, index) => columnOf(output, index)),
        nullFill: false,
        unserved: { table: "sessions", fields: UNSERVED_SESSIONS_FIELDS },
        sorted: { ...inner.sorted, source: internal },
        ...(table.lazyFor === undefined ? {} : { lazyFor: table.lazyFor }),
      },
    ],
  };
};
