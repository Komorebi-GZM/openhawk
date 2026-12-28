import { Predicate, Result, Schema } from "effect";

const orNull = <Value extends Schema.Top>(value: Value) =>
  Schema.optionalKey(Schema.NullOr(value));

const readable = (pattern: RegExp) =>
  Schema.String.check(Schema.isPattern(pattern));

// https://docs.pydantic.dev/2.14/concepts/conversion_table/
const Flag = Schema.Union([
  Schema.Boolean,
  Schema.Literals([0, 1]),
  readable(/^(?:0|1|f|t|n|y|no|yes|off|on|false|true)$/iu),
]);
const Whole = Schema.Union([
  Schema.Int,
  Schema.Boolean,
  readable(/^\s*[-+]?\d+(?:_\d+)*(?:\.0*)?\s*$/u),
]);
const Decimal = Schema.Union([
  Schema.Finite,
  Schema.Boolean,
  readable(
    /^\s*[-+]?(?:(?:\d+(?:_\d+)*(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?|nan|inf(?:inity)?)\s*$/iu,
  ),
]);

const Combiner = Schema.Literals(["AND", "OR"]);

const Bots = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    category: orNull(Schema.String),
    combiner: Combiner,
    items: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        key: Schema.Literals([
          "$raw_user_agent",
          "$ip",
          "$lib",
          "$host",
          "$pathname",
          "$current_url",
          "$browser",
          "$os",
          "$browser_language",
          "$screen_width",
          "$screen_height",
          "$geoip_country_code",
          "$referrer",
          "$referring_domain",
        ]),
        matcher: Schema.Literals(["contains", "regex", "exact", "cidr"]),
        pattern: Schema.String,
      }),
    ),
  }),
);

const Channels = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    channel_type: Schema.String,
    combiner: Combiner,
    items: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        key: Schema.Literals([
          "utm_source",
          "utm_medium",
          "utm_campaign",
          "referring_domain",
          "url",
          "pathname",
          "hostname",
        ]),
        op: Schema.Literals([
          "exact",
          "is_not",
          "is_set",
          "is_not_set",
          "icontains",
          "not_icontains",
          "regex",
          "not_regex",
        ]),
        value: orNull(
          Schema.Union([Schema.String, Schema.Array(Schema.String)]),
        ),
      }),
    ),
  }),
);

export const isFlag = Schema.is(Flag);

export const HARMLESS_MODIFIERS = {
  cookielessTrafficIsRegular: Flag,
  customBotDefinitions: Bots,
  customChannelTypeRules: Channels,
  debug: Flag,
  forceClickhouseDataSkippingIndexes: Schema.Array(Schema.String),
  formatCsvAllowDoubleQuotes: Flag,
  ignoreUnreadColumnSkipIndexes: Flag,
  inCohortVia: Schema.Literals([
    "auto",
    "leftjoin",
    "subquery",
    "leftjoin_conjoined",
  ]),
  inlineCohortCalculation: Schema.Literals(["off", "auto", "always"]),
  keepBotClassificationOutOfPrewhere: Flag,
  materializeRepeatedCTEs: Flag,
  materializedColumnsOptimizationMode: Schema.Literals([
    "disabled",
    "optimized",
  ]),
  mergeFederatedAggregateJoins: Flag,
  negatedPersonFiltersNotIn: Flag,
  optimizeCrossJoins: Flag,
  optimizeJoinedFilters: Flag,
  optimizeProjections: Flag,
  parserMode: Schema.Literals([
    "cpp_only",
    "cpp_with_rust_shadow",
    "cpp_with_rust_py_shadow",
    "rust_with_cpp_shadow",
    "rust_only",
    "rust_py_only",
    "rust_py_with_cpp_shadow",
  ]),
  personIdPushdown: Flag,
  personsArgMaxVersion: Schema.Literals(["auto", "v1", "v2"]),
  personsJoinMode: Schema.Literals(["inner", "left"]),
  propertyGroupsMode: Schema.Literals(["enabled", "disabled", "optimized"]),
  pushDownPredicates: Flag,
  s3TableUseInvalidColumns: Flag,
  sessionFilterGlobalJoin: Flag,
  sessionIdPushdown: Flag,
  sessionPropertyPreAggregation: Flag,
  sessionsV2JoinMode: Schema.Literals(["string", "uuid"]),
  timings: Flag,
  typeAwareCastSimplification: Flag,
  useMaterializedViews: Flag,
  useNewEventsSchema: Flag,
  usePreaggregatedIntermediateResults: Flag,
  usePreaggregatedTableTransforms: Flag,
  useWebAnalyticsPreAggregatedTables: Flag,
  webAnalyticsFirstPageviewFilters: Flag,
};

export const SQL_FIELDS = {
  connectionId: Schema.String,
  executionTarget: Schema.Literals(["default", "managed_trino"]),
  explain: Flag,
  name: Schema.String,
  response: Schema.StructWithRest(
    Schema.Struct({ results: Schema.Array(Schema.Unknown) }),
    [Schema.Record(Schema.String, Schema.Unknown)],
  ),
  sendRawQuery: Flag,
  tags: Schema.Struct({
    name: orNull(Schema.String),
    presetId: orNull(Schema.String),
    productKey: orNull(Schema.String),
    scene: orNull(Schema.String),
  }),
  variables: Schema.Record(
    Schema.String,
    Schema.Struct({
      code_name: Schema.String,
      variableId: Schema.String,
      isNull: orNull(Flag),
      value: Schema.optionalKey(Schema.Unknown),
    }),
  ),
  version: Decimal,
};

const BREAKDOWN_TYPES = [
  "cohort",
  "person",
  "event",
  "event_metadata",
  "element",
  "group",
  "session",
  "hogql",
  "data_warehouse",
  "data_warehouse_person_property",
  "revenue_analytics",
] as const;

export const FILTER_FIELDS = {
  breakdownFilter: Schema.Struct({
    breakdown: orNull(
      Schema.Union([
        Schema.String,
        Whole,
        Schema.Array(Schema.Union([Schema.String, Whole])),
      ]),
    ),
    breakdown_group_type_index: orNull(Whole),
    breakdown_hide_other_aggregation: orNull(Flag),
    breakdown_histogram_bin_count: orNull(Whole),
    breakdown_limit: orNull(Whole),
    breakdown_normalize_url: orNull(Flag),
    breakdown_path_cleaning: orNull(Flag),
    breakdown_type: orNull(Schema.Literals(BREAKDOWN_TYPES)),
    breakdowns: orNull(
      Schema.Array(
        Schema.Struct({
          group_type_index: orNull(Whole),
          histogram_bin_count: orNull(Whole),
          normalize_url: orNull(Flag),
          property: Schema.Union([Schema.String, Whole]),
          type: orNull(Schema.Literals(BREAKDOWN_TYPES)),
        }),
      ).check(Schema.isMaxLength(3)),
    ),
  }),
  compareFilter: Schema.Struct({
    compare: orNull(Flag),
    compare_to: orNull(Schema.String),
  }),
  interval: Schema.Literals([
    "second",
    "minute",
    "hour",
    "day",
    "week",
    "month",
    "quarter",
    "year",
  ]),
  properties: Schema.Array(
    Schema.Unknown.check(
      Schema.makeFilter((item) => Predicate.isObject(item), {
        message: "Each property filter must be an object.",
      }),
    ),
  ),
};

export const DATE_FIELDS = {
  daysOfWeek: Schema.Array(
    Decimal.check(
      Schema.makeFilter((day) => [1, 2, 3, 4, 5, 6, 7].includes(Number(day)), {
        message: "A day of the week is a number from 1 to 7.",
      }),
    ),
  ),
};

type Forms = Readonly<Record<string, Schema.Decoder<unknown>>>;

export const wrongForm = (
  forms: Forms,
  sent: Readonly<Record<string, unknown>> | null | undefined,
) => {
  const [wrong] = Object.entries(forms).flatMap(([name, form]) => {
    const value = sent?.[name];
    if (value === undefined || value === null) {
      return [];
    }
    const read = Schema.decodeUnknownResult(form, {
      onExcessProperty: "error",
    })(value);
    return Result.isFailure(read)
      ? [{ name, reason: read.failure.message }]
      : [];
  });
  return wrong;
};
