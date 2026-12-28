import { Option, Predicate, Schema } from "effect";

import { FilterValue } from "./person-filter-schema.ts";

const Operator = Schema.Literals([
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
]);

const optionalText = Schema.optionalKey(Schema.NullOr(Schema.String));
const property = {
  key: Schema.String,
  label: optionalText,
  value: Schema.optionalKey(FilterValue),
};
const Flag = Schema.optionalKey(Schema.NullOr(Schema.Boolean));
const Whole = Schema.Union([
  Schema.Int,
  Schema.String.check(Schema.isPattern(/^\s*[+-]?\d+\s*$/u)),
]);

const EventFilter = Schema.Struct({
  ...property,
  operator: Schema.optionalKey(Schema.NullOr(Operator)),
  type: Schema.optionalKey(Schema.Literal("event")),
});
const ElementFilter = Schema.Struct({
  ...property,
  key: Schema.Literals(["tag_name", "text", "href", "selector"]),
  operator: Operator,
  type: Schema.Literal("element"),
});
const HogQLFilter = Schema.Struct({
  ...property,
  type: Schema.Literal("hogql"),
});
const BehavioralFilter = Schema.Struct({
  key: Schema.String,
  label: optionalText,
  value: Schema.Literals(["performed_event", "performed_event_multiple"]),
  type: Schema.Literal("behavioral"),
  event_type: Schema.Literals(["events", "actions"]),
  event_filters: Schema.optionalKey(
    Schema.NullOr(
      Schema.Array(
        Schema.Union([
          EventFilter,
          Schema.Struct({
            ...property,
            operator: Operator,
            type: Schema.Literals(["person", "feature"]),
          }),
          ElementFilter,
          HogQLFilter,
        ]),
      ),
    ),
  ),
  explicit_datetime: optionalText,
  explicit_datetime_to: optionalText,
  negation: Flag,
  operator: Schema.optionalKey(Schema.NullOr(Operator)),
  operator_value: Schema.optionalKey(Schema.NullOr(Whole)),
  time_interval: Schema.optionalKey(
    Schema.NullOr(Schema.Literals(["day", "week", "month", "year"])),
  ),
  time_value: Schema.optionalKey(Schema.NullOr(Whole)),
});

const readFilter = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({
      ...property,
      operator: Operator,
      type: Schema.Literals([
        "account_custom_property",
        "data_warehouse",
        "data_warehouse_person_property",
        "error_tracking_issue",
        "event_metadata",
        "feature",
        "log",
        "log_attribute",
        "log_entry",
        "log_resource_attribute",
        "metric_attribute",
        "person",
        "person_metadata",
        "recording",
        "revenue_analytics",
        "session",
        "span",
        "span_attribute",
        "span_resource_attribute",
        "workflow_variable",
      ]),
    }),
    ElementFilter,
    Schema.Struct({
      ...property,
      operator: Operator,
      type: Schema.Literal("group"),
      group_key_names: Schema.optionalKey(
        Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
      ),
      group_type_index: Schema.optionalKey(Schema.NullOr(Whole)),
    }),
    EventFilter,
    Schema.Struct({
      key: Schema.optionalKey(Schema.Literal("id")),
      label: optionalText,
      value: Whole,
      operator: Schema.optionalKey(Schema.NullOr(Operator)),
      type: Schema.optionalKey(Schema.Literal("cohort")),
      cohort_deleted: Flag,
      cohort_missing: Flag,
      cohort_name: optionalText,
    }),
    HogQLFilter,
    Schema.Struct({
      key: Schema.String,
      label: optionalText,
      value: Schema.Union([Schema.Boolean, Schema.String]),
      operator: Schema.optionalKey(Schema.Literal("flag_evaluates_to")),
      type: Schema.Literal("flag"),
    }),
    Schema.Struct({ type: Schema.Literal("empty") }),
    BehavioralFilter,
  ]),
  { onExcessProperty: "error" },
);

export const isStorableFilter = (item: unknown): boolean =>
  Predicate.isObject(item) &&
  (Object.keys(item).length === 0 || Option.isSome(readFilter(item)));
