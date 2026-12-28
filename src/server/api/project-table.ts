import { Effect, Schema } from "effect";

import { DateTimeText, Uuid } from "./api-schemas.ts";
import type { Check } from "./drf.ts";
import {
  bool,
  choice,
  decimal,
  fieldError,
  integer,
  json,
  list,
  missingRelation,
  nullBool,
  objectOrNull,
  relation,
  text,
} from "./drf.ts";
import {
  accessControl,
  conversationsSettings,
  DEFAULT_MODIFIERS,
  errorsToIgnore,
  modifiers,
  pathCleaningFilters,
  projectToken,
  RETENTION_DAYS,
  RETENTION_PERIODS,
  tags,
  testAccountFilters,
  withoutBlanks,
} from "./project-checks.ts";
import {
  CURRENCIES,
  Currency,
  SETUP_TASK_IDS,
  TIMEZONES,
} from "./project-choices.ts";
import { ANALYTICS_CONFIGS } from "./project-configs.ts";
import {
  recordingLinkedFlag,
  recordingTriggerGroups,
} from "./recording-checks.ts";
import { mergedMasking, recordingMasking } from "./recording-masking.ts";

const Json = Schema.Unknown;
const Obj = Schema.Record(Schema.String, Schema.Unknown);
const NullInt = Schema.NullOr(Schema.Int);
const NullStr = Schema.NullOr(Schema.String);
const NullBool = Schema.NullOr(Schema.Boolean);
const Strings = Schema.Array(Schema.String);
const Decimal = Schema.String.annotate({ format: "decimal" });
const Timezone = Schema.Literals(TIMEZONES);
export const IntChoice = (choices: readonly number[]) =>
  Schema.Int.check(
    Schema.makeFilter((value: number) => choices.includes(value), {
      toJsonSchema: () => ({ enum: [...choices] }),
    }),
  );
export const MembershipLevel = IntChoice([1, 8, 15]);

const hashModeChoice = choice([0, 1, 2], { nullable: true });
const supportedHashMode: Check = (attr, value) =>
  Effect.flatMap(hashModeChoice(attr, value), (mode) =>
    mode === null || mode === 0
      ? Effect.succeed(mode)
      : Effect.fail(
          fieldError(
            attr,
            "unsupported",
            "Cookieless server hash mode isn't supported. Only 0 is allowed.",
          ),
        ),
  );

type Combine = (stored: unknown, sent: unknown) => unknown;

interface Flags {
  readonly member?: true;
  readonly merged?: true;
  readonly combine?: Combine;
  readonly projectOnly?: true;
  readonly unstored?: true;
}

const row = <Shape extends Schema.Top>(schema: Shape) => ({
  kind: "row" as const,
  schema,
});
const computed = <Shape extends Schema.Top>(
  schema: Shape,
  value: Shape["Type"],
) => ({
  kind: "computed" as const,
  schema,
  value,
});
const column = <Shape extends Schema.Top>(schema: Shape, check: Check) => ({
  kind: "column" as const,
  schema,
  check,
});
const setting = <Shape extends Schema.Top>(
  schema: Shape,
  check: Check,
  value: unknown,
  flags: Flags = {},
) => ({ kind: "setting" as const, schema, check, value, ...flags });

const anyOf = json(true);
const nullableObject = objectOrNull();
const nullableList = list(anyOf, { nullable: true });
const PERSONAL = { member: true } as const;
const OF_PROJECT = { projectOnly: true } as const;

export const PROJECT_FIELDS = {
  id: row(Schema.Int),
  organization: row(NullStr),
  is_ai_data_processing_approved: computed(NullBool, true),
  name: column(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    text({ max: 200 }),
  ),
  logo_media_id: setting(
    Schema.NullOr(Uuid),
    missingRelation("This image was not uploaded to this project."),
    null,
    OF_PROJECT,
  ),
  product_description: setting(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(1000))),
    text({ max: 1000, nullable: true, blank: true }),
    null,
    { member: true, projectOnly: true },
  ),
  tags: setting(Strings, tags, [], { member: true, projectOnly: true }),
  created_at: row(DateTimeText),
  effective_membership_level: row(Schema.NullOr(MembershipLevel)),
  has_group_types: row(Schema.Boolean),
  group_types: row(Schema.Array(Obj)),
  live_events_token: computed(NullStr, null),
  updated_at: row(Schema.NullOr(DateTimeText)),
  uuid: row(Uuid),
  api_token: column(Schema.String, projectToken),
  app_urls: setting(
    Schema.Array(NullStr),
    withoutBlanks(list(text({ max: 200, nullable: true }))),
    [],
  ),
  anonymize_ips: column(Schema.Boolean, bool),
  completed_snippet_onboarding: setting(Schema.Boolean, bool, false, PERSONAL),
  ingested_event: row(Schema.Boolean),
  test_account_filters: setting(Json, testAccountFilters, []),
  test_account_filters_default_checked: setting(NullBool, nullBool, null),
  path_cleaning_filters: setting(Json, pathCleaningFilters, []),
  is_demo: setting(Schema.Boolean, bool, false),
  timezone: setting(Timezone, choice(TIMEZONES), "UTC"),
  data_attributes: setting(Json, json(false), ["data-attr"]),
  person_display_name_properties: setting(
    Schema.NullOr(Strings),
    list(text({ max: 400 }), { nullable: true }),
    null,
  ),
  autocapture_opt_out: setting(NullBool, nullBool, null),
  autocapture_exceptions_opt_in: setting(NullBool, nullBool, true, PERSONAL),
  autocapture_web_vitals_opt_in: setting(NullBool, nullBool, true, PERSONAL),
  autocapture_web_vitals_allowed_metrics: setting(Json, anyOf, null, PERSONAL),
  autocapture_exceptions_errors_to_ignore: setting(Json, errorsToIgnore, null),
  capture_console_log_opt_in: setting(NullBool, nullBool, true),
  capture_performance_opt_in: setting(NullBool, nullBool, true),
  session_recording_opt_in: setting(Schema.Boolean, bool, false, PERSONAL),
  session_recording_sample_rate: setting(
    Schema.NullOr(Decimal),
    decimal(3, 2, { min: 0, max: 1, nullable: true }),
    null,
  ),
  session_recording_minimum_duration_milliseconds: setting(
    NullInt,
    integer({ min: 0, max: 30_000, nullable: true }),
    null,
  ),
  session_recording_linked_flag: setting(Json, recordingLinkedFlag, null),
  session_recording_network_payload_capture_config: setting(
    Json,
    nullableObject,
    null,
  ),
  session_recording_masking_config: setting(Json, recordingMasking, null, {
    combine: mergedMasking,
  }),
  session_recording_url_trigger_config: setting(
    Schema.NullOr(Schema.Array(Json)),
    nullableList,
    [],
  ),
  session_recording_url_blocklist_config: setting(
    Schema.NullOr(Schema.Array(Json)),
    nullableList,
    [],
  ),
  session_recording_event_trigger_config: setting(
    Schema.NullOr(Schema.Array(NullStr)),
    list(text({ nullable: true, blank: true }), { nullable: true }),
    [],
  ),
  session_recording_trigger_match_type_config: setting(
    NullStr,
    text({ max: 24, nullable: true, blank: true }),
    null,
  ),
  session_recording_trigger_groups: setting(Json, recordingTriggerGroups, null),
  session_recording_retention_period: column(
    Schema.Literals(RETENTION_PERIODS),
    choice(Object.keys(RETENTION_DAYS)),
  ),
  session_replay_config: setting(Json, nullableObject, null, { merged: true }),
  survey_config: setting(Json, nullableObject, null, { merged: true }),
  access_control: setting(Schema.Boolean, accessControl, false, {
    unstored: true,
  }),
  week_start_day: setting(
    Schema.NullOr(IntChoice([0, 1])),
    choice([0, 1], { nullable: true }),
    null,
  ),
  primary_dashboard: setting(NullInt, relation, null, PERSONAL),
  home_tab_dashboard: setting(NullInt, relation, null, {
    member: true,
    projectOnly: true,
  }),
  live_events_columns: setting(
    Schema.NullOr(Strings),
    list(text(), { nullable: true }),
    null,
  ),
  recording_domains: setting(
    Schema.NullOr(Schema.Array(NullStr)),
    withoutBlanks(list(text({ max: 200, nullable: true }), { nullable: true })),
    null,
  ),
  person_on_events_querying_enabled: computed(Schema.Boolean, false),
  inject_web_apps: setting(NullBool, nullBool, false),
  extra_settings: setting(Json, anyOf, { recorder_script: "posthog-recorder" }),
  modifiers: setting(Json, modifiers, null, { merged: true }),
  default_modifiers: computed(Obj, DEFAULT_MODIFIERS),
  has_completed_onboarding_for: setting(Json, anyOf, null, PERSONAL),
  surveys_opt_in: setting(NullBool, nullBool, null, PERSONAL),
  heatmaps_opt_in: setting(NullBool, nullBool, null),
  product_intents: computed(Schema.Array(Obj), []),
  flags_persistence_default: setting(NullBool, nullBool, false),
  heatmaps_screenshot_secret: computed(NullStr, null),
  receive_org_level_activity_logs: setting(NullBool, nullBool, false),
  business_model: setting(
    Schema.NullOr(Schema.Literals(["b2b", "b2c", "other", ""])),
    choice(["b2b", "b2c", "other"], { nullable: true, blank: true }),
    null,
  ),
  conversations_enabled: setting(NullBool, nullBool, null),
  conversations_settings: setting(
    Schema.NullOr(Obj),
    conversationsSettings,
    null,
    { merged: true },
  ),
  logs_settings: setting(
    Json,
    objectOrNull("logs_settings must be an object or null."),
    null,
  ),
  proactive_tasks_enabled: setting(NullBool, nullBool, null),
  available_setup_task_ids: computed(
    Schema.Array(Schema.Literals(SETUP_TASK_IDS)),
    SETUP_TASK_IDS,
  ),
  is_pending_deletion: row(NullBool),
  deletion_scheduled_at: row(Schema.NullOr(DateTimeText)),
  project_id: row(Schema.Int),
  user_access_level: row(NullStr),
  managed_viewsets: computed(Schema.Record(Schema.String, Schema.Boolean), {
    engineering_analytics: false,
    revenue_analytics: false,
  }),
  realtime_cohorts: computed(
    Schema.Struct({
      access: Schema.Literals(["off", "serving"]),
      cohorts_used: NullInt,
      max_cohorts: NullInt,
    }),
    { access: "off", cohorts_used: null, max_cohorts: null },
  ),
  available_error_tracking_ai_features: computed(
    Schema.Array(Schema.Literals(["issue_summaries"])),
    [],
  ),
  flag_evaluations_mode: computed(IntChoice([0, 1, 2]), 0),
  flag_calls_only_in_flag_evaluations: computed(Schema.Boolean, false),
  api_host: row(Schema.String),
  ...ANALYTICS_CONFIGS,
  base_currency: setting(Currency, choice(CURRENCIES), "USD"),
  capture_dead_clicks: setting(NullBool, nullBool, false),
  cookieless_server_hash_mode: setting(
    Schema.NullOr(IntChoice([0, 1, 2])),
    supportedHashMode,
    0,
  ),
  human_friendly_comparison_periods: setting(NullBool, nullBool, false),
  feature_flag_confirmation_enabled: setting(NullBool, nullBool, false),
  feature_flag_confirmation_message: setting(
    NullStr,
    text({ nullable: true, blank: true }),
    null,
  ),
  default_evaluation_contexts_enabled: setting(NullBool, nullBool, false),
  require_evaluation_contexts: setting(NullBool, nullBool, false),
  default_data_theme: setting(
    NullInt,
    integer({ min: -2_147_483_648, max: 2_147_483_647, nullable: true }),
    null,
  ),
  onboarding_tasks: setting(Json, anyOf, null, PERSONAL),
  web_analytics_pre_aggregated_tables_enabled: setting(
    NullBool,
    nullBool,
    false,
  ),
};

type Table = typeof PROJECT_FIELDS;
export type FieldName = keyof Table;
type Entry = Table[FieldName];
export type NamesOf<Kind extends Entry["kind"]> = {
  [Name in FieldName]: Table[Name] extends { readonly kind: Kind }
    ? Name
    : never;
}[FieldName];
export type WritableName = NamesOf<"column" | "setting" | "config">;

export type WithStored<Answer> = {
  readonly [Name in keyof Answer]: Name extends NamesOf<"setting">
    ? unknown
    : Answer[Name];
};

export const FIELD_NAMES = Object.keys(PROJECT_FIELDS).filter(
  (name): name is FieldName => Object.hasOwn(PROJECT_FIELDS, name),
);

export const isWritable = (name: FieldName): name is WritableName =>
  "check" in PROJECT_FIELDS[name];

const namesWhere = (keep: (entry: Entry) => boolean): ReadonlySet<string> =>
  new Set(FIELD_NAMES.filter((name) => keep(PROJECT_FIELDS[name])));

const valuesOf = (kind: Entry["kind"]): Readonly<Record<string, unknown>> =>
  Object.fromEntries(
    FIELD_NAMES.flatMap((name) => {
      const entry = PROJECT_FIELDS[name];
      return entry.kind === kind && "value" in entry
        ? [[name, entry.value]]
        : [];
    }),
  );

export const WRITE_CHECKS: Readonly<Record<string, Check>> = Object.fromEntries(
  FIELD_NAMES.flatMap((name) => {
    const entry = PROJECT_FIELDS[name];
    return "check" in entry ? [[name, entry.check]] : [];
  }),
);
export const SETTING_DEFAULTS = valuesOf("setting");
export const CONFIG_DEFAULTS = valuesOf("config");

export const COMPUTED_VALUES = valuesOf("computed");
export const COLUMNS = namesWhere((entry) => entry.kind === "column");
export const CREATE_IGNORES = namesWhere((entry) => entry.kind === "config");
export const MERGED = namesWhere((entry) => "merged" in entry);
export const COMBINED: ReadonlyMap<string, Combine> = new Map(
  FIELD_NAMES.flatMap((name) => {
    const entry = PROJECT_FIELDS[name];
    return "combine" in entry ? [[name, entry.combine] as const] : [];
  }),
);
export const PROJECT_ONLY = namesWhere((entry) => "projectOnly" in entry);
export const UNSTORED = namesWhere((entry) => "unstored" in entry);
const MEMBER_SETTINGS = namesWhere((entry) => "member" in entry);

export const adminSettingName = (name: string): string | undefined => {
  if (MEMBER_SETTINGS.has(name)) {
    return undefined;
  }
  return name === "logo_media_id" ? "logo_media" : name;
};
