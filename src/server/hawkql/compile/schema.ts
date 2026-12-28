import type { TypedProperties } from "../../../property-types/property-types.ts";
import type { Expr } from "../ast.ts";
import { binary, cast } from "./context.ts";
import { everyMatch } from "./every-match.ts";
import { PERSON_ID } from "./person-ids.ts";
import type { Ty } from "./types.ts";
import { arrayTy, ty } from "./types.ts";

export interface GroupReassignment {
  readonly index: number;
  readonly from: string;
  readonly to: string;
  readonly at: string;
}

export interface GroupTypeSpan {
  readonly until: string | undefined;
  readonly type: string;
}

export const groupTypeSpans = (
  index: number,
  current: string,
  reassignments: readonly GroupReassignment[],
): readonly GroupTypeSpan[] => {
  const slot = reassignments
    .filter((reassignment) => reassignment.index === index)
    .toSorted((left, right) => Date.parse(left.at) - Date.parse(right.at));
  return [
    ...slot.map((reassignment) => ({
      until: reassignment.at,
      type: reassignment.from,
    })),
    { until: undefined, type: current },
  ];
};

export interface ProjectLayout {
  readonly groupTypes: readonly (string | undefined)[];
  readonly groupReassignments: readonly GroupReassignment[];
  readonly propertyTypes: TypedProperties;
}

export const EMPTY_LAYOUT: ProjectLayout = {
  groupTypes: [],
  groupReassignments: [],
  propertyTypes: new Map(),
};

export const COMPUTED_TEXT_COLUMNS: ReadonlyMap<string, string> = new Map([
  ["$exception_fingerprint", "fingerprint"],
]);

type ColumnBuilder = (column: (physical: string) => Expr) => Expr;

export interface EventsColumn {
  readonly name: string;
  readonly ty: Ty;
  readonly build: ColumnBuilder;
  readonly star: boolean;
  readonly personKey?: true;
  readonly computed?: true;
}

const call = (name: string, ...args: Expr[]): Expr => ({
  kind: "call",
  name,
  args,
  distinct: false,
});
const text = (value: string): Expr => ({ kind: "constant", value });

const plain = (name: string, physical: string, type: Ty): EventsColumn => ({
  name,
  ty: type,
  build: (column) => column(physical),
  star: true,
});

const unlessPersonless = (properties: Expr, value: Expr): Expr => ({
  kind: "case",
  whens: [
    {
      condition: {
        kind: "binary",
        op: "=",
        left: call("json_bool", properties, text("$process_person_profile")),
        right: { kind: "constant", value: false },
      },
      result: { kind: "constant", value: null },
    },
  ],
  otherwise: value,
});

const groupFromGroups = (properties: Expr, type: string): Expr =>
  unlessPersonless(
    properties,
    call("json_text", properties, text("$groups"), text(type)),
  );

export const groupAt = (
  properties: Expr,
  receivedAt: Expr,
  index: number,
  current: string,
  reassignments: readonly GroupReassignment[],
): Expr => {
  const spans = groupTypeSpans(index, current, reassignments);
  const whens = spans.flatMap(({ until, type }) =>
    until === undefined
      ? []
      : [
          {
            condition: binary("<", receivedAt, cast(text(until), "TIMESTAMP")),
            result: groupFromGroups(properties, type),
          },
        ],
  );
  const otherwise = groupFromGroups(properties, current);
  return whens.length === 0 ? otherwise : { kind: "case", whens, otherwise };
};

const groupColumn = (index: number, layout: ProjectLayout): EventsColumn => {
  const type = layout.groupTypes[index];
  return {
    name: `$group_${index}`,
    ty: ty("string"),
    star: true,
    ...(type === undefined ? {} : { computed: true }),
    build: (column) => {
      if (type === undefined) {
        return text("");
      }
      const stored = call(
        "json_text",
        column("properties"),
        text(`$group_${index}`),
      );
      const json = groupAt(
        column("properties"),
        column("received_at"),
        index,
        type,
        layout.groupReassignments,
      );
      return call("coalesce", json, stored, text(""));
    },
  };
};

const elementsChain: ColumnBuilder = (column) =>
  call(
    "coalesce",
    call("json_text", column("properties"), text("$elements_chain")),
    text(""),
  );

const CHAIN_HREF = '(?::|")href="(.*?)"';

const elementsChainHref: ColumnBuilder = (column) => {
  const chain = elementsChain(column);
  return {
    kind: "case",
    whens: [
      {
        condition: call("regex_match", chain, text(CHAIN_HREF), text("s")),
        result: call(
          "regexp_replace",
          chain,
          text(`(?s)^.*?${CHAIN_HREF}.*$`),
          text("$1"),
        ),
      },
    ],
    otherwise: text(""),
  };
};

const CHAIN_ARRAYS = [
  ["elements_chain_texts", '(?::|")text="(.*?)"'],
  ["elements_chain_ids", '(?::|")attr_id="(.*?)"'],
  [
    "elements_chain_elements",
    "(?:^|;)(a|button|form|input|select|textarea|label)(?:[.]|$|:)",
  ],
] as const;

export const eventsColumns = (
  layout: ProjectLayout,
): ReadonlyMap<string, EventsColumn> => {
  const columns: EventsColumn[] = [
    plain("uuid", "uuid", { ...ty("string"), eventUuid: true }),
    plain("event", "event", ty("string")),
    plain("properties", "properties", ty("json")),
    plain("timestamp", "timestamp", ty("datetime")),
    plain("distinct_id", "distinct_id", ty("string")),
    {
      name: "elements_chain",
      ty: ty("string"),
      star: true,
      build: elementsChain,
    },
    plain("created_at", "received_at", ty("datetime")),
    {
      name: "$session_id",
      ty: ty("string"),
      star: true,
      build: (column) => call("coalesce", column("session_id"), text("")),
    },
    {
      name: "$window_id",
      ty: ty("string"),
      star: true,
      build: (column) =>
        call(
          "coalesce",
          call("json_text", column("properties"), text("$window_id")),
          text(""),
        ),
    },
    {
      name: "person_mode",
      ty: ty("string"),
      star: true,
      build: (column) => ({
        kind: "case",
        whens: [
          {
            condition: binary("=", column("process_person"), {
              kind: "constant",
              value: false,
            }),
            result: text("propertyless"),
          },
        ],
        otherwise: text("full"),
      }),
    },
    ...[0, 1, 2, 3, 4].map((index) => groupColumn(index, layout)),
    {
      name: "elements_chain_href",
      ty: ty("string"),
      star: true,
      build: elementsChainHref,
    },
    ...CHAIN_ARRAYS.map(([name, pattern]): EventsColumn => ({
      name,
      ty: arrayTy(ty("string")),
      star: true,
      build: (column) =>
        call("array_distinct", everyMatch(elementsChain(column), pattern)),
    })),
    {
      name: "person_id",
      ty: PERSON_ID,
      star: false,
      personKey: true,
      computed: true,
      build: (column) => column("person_key"),
    },
  ];
  return new Map(columns.map((column) => [column.name, column]));
};

export const RESERVED_NAMES: ReadonlySet<string> = new Set([
  "team_id",
  "project_id",
  "_p0",
  "_p1",
  "_n",
]);

export const UNSERVED_EVENTS_FIELDS: ReadonlySet<string> = new Set([
  "person",
  "pdi",
  "poe",
  "goe_0",
  "goe_1",
  "goe_2",
  "goe_3",
  "goe_4",
  "group_0",
  "group_1",
  "group_2",
  "group_3",
  "group_4",
  "session",
  "$session_id_uuid",
  "event_person_id",
]);
