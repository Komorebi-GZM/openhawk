import { Effect, Predicate, Schema } from "effect";

import type { Check } from "./drf.ts";
import { fieldError, pythonText, truthy, typeName } from "./drf.ts";
import { Currency } from "./project-choices.ts";

const optional = <Shape extends Schema.Top>(schema: Shape) =>
  Schema.optionalKey(Schema.NullOr(schema));

const constant = (value: string) =>
  Schema.String.check(
    Schema.makeFilter((given: string) => given === value, {
      toJsonSchema: () => ({ type: "string", const: value }),
    }),
  );

const MATH_TYPES = [
  [
    "total",
    "dau",
    "weekly_active",
    "monthly_active",
    "unique_session",
    "first_time_for_user",
    "first_matching_event_for_user",
  ],
  ["total", "first_time_for_user", "first_time_for_user_with_filters"],
  ["avg", "sum", "min", "max", "median", "p75", "p90", "p95", "p99"],
  [
    "avg_count_per_actor",
    "min_count_per_actor",
    "max_count_per_actor",
    "median_count_per_actor",
    "p75_count_per_actor",
    "p90_count_per_actor",
    "p95_count_per_actor",
    "p99_count_per_actor",
  ],
  ["unique_group", "first_time_for_group", "first_matching_event_for_group"],
  [
    "total",
    "sum",
    "unique_session",
    "min",
    "max",
    "avg",
    "dau",
    "unique_group",
    "hogql",
  ],
  ["total", "dau"],
] as const;

const PROPERTY_OPERATORS = [
  "exact",
  "is_not",
  "icontains",
  "not_icontains",
  "starts_with",
  "not_starts_with",
  "ends_with",
  "not_ends_with",
  "regex",
  "not_regex",
  "gt",
  "gte",
  "lt",
  "lte",
  "is_set",
  "is_not_set",
  "is_date_exact",
  "is_date_before",
  "is_date_after",
  "between",
  "not_between",
  "min",
  "max",
  "in",
  "not_in",
  "is_cleaned_path_exact",
  "is_cleaned_path_not_exact",
  "flag_evaluates_to",
  "semver_eq",
  "semver_neq",
  "semver_gt",
  "semver_gte",
  "semver_lt",
  "semver_lte",
  "semver_tilde",
  "semver_caret",
  "semver_wildcard",
  "icontains_multi",
  "not_icontains_multi",
] as const;

const Operator = Schema.Literals(PROPERTY_OPERATORS);
const Scalar = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]);
const Value = Schema.Union([
  Schema.Array(Scalar),
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
]);
const GroupTypeIndex = Schema.Literals([0, 1, 2, 3, 4]);

const filter = (type: string, fields: Schema.Struct.Fields) =>
  Schema.Struct({
    label: optional(Schema.String),
    type: Schema.optionalKey(constant(type)),
    ...fields,
  });

const PropertyFilter = Schema.Union([
  filter("event", {
    key: Schema.String,
    operator: optional(Operator),
    value: optional(Value),
  }),
  filter("person", {
    key: Schema.String,
    operator: Operator,
    value: optional(Value),
  }),
  filter("cohort", {
    cohort_deleted: optional(Schema.Boolean),
    cohort_missing: optional(Schema.Boolean),
    cohort_name: optional(Schema.String),
    key: Schema.optionalKey(constant("id")),
    operator: optional(Operator),
    value: Schema.Int,
  }),
  filter("element", {
    key: Schema.Literals(["tag_name", "text", "href", "selector"]),
    operator: Operator,
    value: optional(Value),
  }),
  filter("hogql", { key: Schema.String, value: optional(Value) }),
  filter("data_warehouse", {
    key: Schema.String,
    operator: Operator,
    value: optional(Value),
  }),
]);

const goalSchema = (kind: string, fields: Schema.Struct.Fields) =>
  Schema.Struct({
    conversion_goal_id: Schema.String,
    conversion_goal_name: Schema.String,
    counts_as_customer: optional(Schema.Boolean),
    counts_as_revenue: optional(Schema.Boolean),
    custom_name: optional(Schema.String),
    kind: constant(kind),
    math: optional(
      Schema.Union([
        ...MATH_TYPES.map((choices) => Schema.Literals(choices)),
        constant("hogql"),
      ]),
    ),
    math_group_type_index: optional(GroupTypeIndex),
    math_hogql: optional(Schema.String),
    math_multiplier: optional(Schema.Finite),
    math_property: optional(Schema.String),
    math_property_revenue_currency: optional(
      Schema.Struct({
        property: optional(Schema.String),
        static: optional(Currency),
      }),
    ),
    math_property_type: optional(Schema.String),
    name: Schema.String,
    optionalInFunnel: optional(Schema.Boolean),
    properties: optional(Schema.Array(PropertyFilter)),
    response: optional(Schema.Record(Schema.String, Schema.Unknown)),
    schema_map: Schema.Record(Schema.String, Schema.Unknown),
    use_in_recommendations: optional(Schema.Boolean),
    version: optional(Schema.Finite),
    ...fields,
  });

const GOALS = {
  EventsNode: goalSchema("EventsNode", {
    event: optional(Schema.String),
    limit: optional(Schema.Int),
    orderBy: optional(Schema.Array(Schema.String)),
  }),
  ActionsNode: goalSchema("ActionsNode", { id: Schema.Int }),
  DataWarehouseNode: goalSchema("DataWarehouseNode", {
    distinct_id_field: Schema.String,
    dw_source_type: optional(Schema.String),
    id: Schema.String,
    id_field: Schema.String,
    table_name: Schema.String,
    timestamp_field: Schema.String,
  }),
};

export const ConversionGoals = Schema.Array(
  Schema.Union([GOALS.EventsNode, GOALS.ActionsNode, GOALS.DataWarehouseNode]),
);

const isKind = (kind: unknown): kind is keyof typeof GOALS =>
  typeof kind === "string" && Object.hasOwn(GOALS, kind);

const PYTHON_INTEGER = /^\s*[+-]?\d+(?:_\d+)*\s*$/u;

const actionId = (id: unknown): number | undefined => {
  if (typeof id === "boolean") {
    return Number(id);
  }
  if (typeof id === "number" && Number.isFinite(id)) {
    return Math.trunc(id);
  }
  return typeof id === "string" && PYTHON_INTEGER.test(id)
    ? Number.parseInt(id.replaceAll("_", ""), 10)
    : undefined;
};

const WAREHOUSE_FIELDS = [
  "id_field",
  "distinct_id_field",
  "table_name",
  "timestamp_field",
] as const;

const got = (value: unknown) => `got <class '${typeName(value ?? null)}'>`;

const isPythonInt = (value: unknown) =>
  typeof value === "boolean" || Number.isInteger(value);

const goalProblem = (
  goal: Readonly<Record<string, unknown>>,
): string | undefined => {
  const { id, kind } = goal;
  if (typeof goal["name"] !== "string") {
    return `Conversion goal name must be a string, ${got(goal["name"])}`;
  }
  if (truthy(id) && typeof id !== "string" && !isPythonInt(id)) {
    return `Conversion goal id must be a string or integer, ${got(id)}`;
  }
  if (
    !Predicate.isObject(goal["schema_map"]) ||
    Array.isArray(goal["schema_map"])
  ) {
    return `Conversion goal schema_map must be a dictionary, ${got(goal["schema_map"])}`;
  }
  if (kind === undefined || kind === null) {
    return "Conversion goal must have a 'kind' field";
  }
  if (kind === "EventsNode") {
    return truthy(id) && typeof id !== "string"
      ? `Conversion goal id must be a string, ${got(id)}`
      : undefined;
  }
  if (kind === "ActionsNode") {
    return actionId(id) === undefined
      ? `Conversion goal id must be convertible to an integer, ${got(id)}`
      : undefined;
  }
  if (kind !== "DataWarehouseNode") {
    return `Conversion goal kind must be one of EventsNode, ActionsNode or DataWarehouseNode, got ${pythonText(kind)}`;
  }
  if (typeof id !== "string") {
    return `Conversion goal id must be a string, ${got(id)}`;
  }
  for (const name of WAREHOUSE_FIELDS) {
    if (goal[name] === undefined || goal[name] === null) {
      return `DataWarehouseNode conversion goal must have ${name === "id_field" ? "an" : "a"} '${name}' field`;
    }
    if (typeof goal[name] !== "string") {
      return `Conversion goal ${name} must be a string, ${got(goal[name])}`;
    }
  }
  return undefined;
};

const duplicateNames = (
  goals: readonly Readonly<Record<string, unknown>>[],
) => {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const { conversion_goal_name: name } of goals) {
    if (typeof name === "string" && truthy(name)) {
      (seen.has(name) ? repeated : seen).add(name);
    }
  }
  return [...repeated].toSorted();
};

const refuse = (attr: string, detail: string) =>
  Effect.fail(fieldError(attr, "invalid", detail));

export const conversionGoals: Check = (attr, value) =>
  Effect.gen(function* checkGoals() {
    if (value === null) {
      return yield* fieldError(attr, "null", "This field may not be null.");
    }
    if (!truthy(value)) {
      return [];
    }
    if (!Array.isArray(value)) {
      return yield* refuse(attr, "conversion_goals must be a list");
    }
    const given: readonly unknown[] = value;
    const goals: Readonly<Record<string, unknown>>[] = [];
    for (const goal of given) {
      if (!Predicate.isObject(goal) || Array.isArray(goal)) {
        return yield* refuse(
          attr,
          `Conversion goal must be a dictionary, ${got(goal)}`,
        );
      }
      const problem = goalProblem(goal);
      if (problem !== undefined) {
        return yield* refuse(attr, problem);
      }
      goals.push(
        goal["kind"] === "ActionsNode"
          ? { ...goal, id: actionId(goal["id"]) }
          : goal,
      );
    }
    const duplicates = duplicateNames(goals);
    if (duplicates.length > 0) {
      return yield* refuse(
        attr,
        `Conversion goal names must be unique. Duplicate names: ${duplicates.join(", ")}`,
      );
    }
    const checked: unknown[] = [];
    for (const [index, goal] of goals.entries()) {
      const { kind } = goal;
      const schema = isKind(kind) ? GOALS[kind] : GOALS.EventsNode;
      const decoded = yield* Schema.decodeUnknownEffect(schema)(goal).pipe(
        Effect.mapError((error) =>
          fieldError(
            attr,
            "invalid",
            `Conversion goal ${index + 1} doesn't match ${pythonText(kind)}: ${error.message.replaceAll(/\s+/gu, " ")}`,
          ),
        ),
      );
      checked.push(decoded);
    }
    return checked;
  });
