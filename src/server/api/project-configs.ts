import { Effect, Predicate, Schema, Struct } from "effect";

import {
  pinReferences,
  Pins,
  pinsFull,
  pinsPartial,
  RolePins,
} from "./account-pins.ts";
import { ConversionGoals, conversionGoals } from "./conversion-goals.ts";
import type { Field } from "./drf-body.ts";
import { checkOf, field, optionalStruct, schemaOf } from "./drf-body.ts";
import type { Check } from "./drf.ts";
import {
  bool,
  choice,
  dictionary,
  integer,
  json,
  list,
  nested,
  text,
} from "./drf.ts";
import { EmailUtmParams, emailUtmParams } from "./email-utm.ts";
import { CURRENCIES, Currency } from "./project-choices.ts";

const Json = Schema.Unknown;
const Obj = Schema.Record(Schema.String, Schema.Unknown);
const NullInt = Schema.NullOr(Schema.Int);
const Strings = Schema.Array(Schema.String);

type Then = (
  attr: string,
  given: Readonly<Record<string, unknown>>,
  checked: Readonly<Record<string, unknown>>,
) => Effect.Effect<unknown, Effect.Error<ReturnType<Check>>>;

const config = <Fields extends Readonly<Record<string, Field>>>(
  fields: Fields,
  value: Readonly<Record<string, unknown>>,
  then?: Then,
) => ({
  kind: "config" as const,
  schema: optionalStruct(Struct.map(fields, schemaOf)),
  check: ((attr, given) =>
    Effect.tap(nested(Struct.map(fields, checkOf))(attr, given), (checked) =>
      then === undefined ||
      !Predicate.isObject(given) ||
      !Predicate.isObject(checked)
        ? Effect.void
        : then(attr, given, checked),
    )) satisfies Check,
  value,
  merged: true as const,
  projectOnly: true as const,
});

const anyOf = json(true);
const strings = list(text({ max: 2000, blank: true }));
const optionalInt = integer({ nullable: true });
const atLeastZero = integer({ min: 0, nullable: true });
const ATTRIBUTION_MODES = [
  "first_touch",
  "last_touch",
  "linear",
  "time_decay",
  "position_based",
] as const;
const CONSENT_MODES = ["off", "opt_out", "opt_in"] as const;

export const ANALYTICS_CONFIGS = {
  revenue_analytics_config: config(
    {
      base_currency: field(Currency, choice(CURRENCIES)),
      events: field(Json, anyOf),
      filter_test_accounts: field(Schema.Boolean, bool),
    },
    { base_currency: "USD", events: [], filter_test_accounts: false },
  ),
  marketing_analytics_config: config(
    {
      sources_map: field(Obj, dictionary),
      conversion_goals: field(ConversionGoals, conversionGoals),
      attribution_window_days: field(Schema.Int, integer({ min: 1, max: 90 })),
      attribution_mode: field(
        Schema.Literals(ATTRIBUTION_MODES),
        choice(ATTRIBUTION_MODES),
      ),
      filter_test_accounts: field(Schema.Boolean, bool),
      campaign_name_mappings: field(Obj, dictionary),
      custom_source_mappings: field(Obj, dictionary),
      campaign_field_preferences: field(Obj, dictionary),
    },
    {
      attribution_mode: "last_touch",
      attribution_window_days: 90,
      campaign_field_preferences: {},
      campaign_name_mappings: {},
      conversion_goals: [],
      custom_source_mappings: {},
      filter_test_accounts: false,
      sources_map: {},
    },
  ),
  customer_analytics_config: config(
    {
      activity_event: field(Json, anyOf),
      signup_pageview_event: field(Json, anyOf),
      signup_event: field(Json, anyOf),
      subscription_event: field(Json, anyOf),
      payment_event: field(Json, anyOf),
      account_group_type_index: field(NullInt, optionalInt),
      default_pinned_properties: field(
        Pins,
        pinsPartial("default_pinned_properties"),
      ),
      role_default_pinned_properties: field(
        RolePins,
        pinsPartial("role_default_pinned_properties"),
      ),
    },
    {
      account_group_type_index: null,
      activity_event: {
        event: "$pageview",
        kind: "EventsNode",
        name: "$pageview",
      },
      default_pinned_properties: [],
      payment_event: {},
      role_default_pinned_properties: [],
      signup_event: {},
      signup_pageview_event: {},
      subscription_event: {},
    },
    (attr, given, checked) =>
      Effect.andThen(pinsFull(attr, given), pinReferences(checked)),
  ),
  workflows_config: config(
    {
      capture_workflows_engagement_events: field(Schema.Boolean, bool),
      email_tracking_consent_mode: field(
        Schema.Literals(CONSENT_MODES),
        choice(CONSENT_MODES),
      ),
      email_utm_tags_enabled: field(Schema.Boolean, bool),
      email_utm_params: field(EmailUtmParams, emailUtmParams),
      email_workflow_run_link_tag_enabled: field(Schema.Boolean, bool),
      workflow_task_rate_limit_per_day: field(NullInt, atLeastZero),
      workflow_task_team_rate_limit_per_day: field(NullInt, atLeastZero),
      replay_vision_scan_rate_limit_per_day: field(NullInt, atLeastZero),
      replay_vision_scan_team_rate_limit_per_day: field(NullInt, atLeastZero),
      default_email_integration_id: field(NullInt, optionalInt),
      marketing_frequency_cap_max_messages: field(
        NullInt,
        integer({ min: 1, max: 1000, nullable: true }),
      ),
      marketing_frequency_cap_window_days: field(
        NullInt,
        integer({ min: 1, max: 30, nullable: true }),
      ),
      marketing_frequency_cap_hold_hours: field(
        NullInt,
        integer({ min: 1, max: 168, nullable: true }),
      ),
    },
    {
      capture_workflows_engagement_events: true,
      default_email_integration_id: null,
      email_tracking_consent_mode: "off",
      email_utm_params: {},
      email_utm_tags_enabled: false,
      email_workflow_run_link_tag_enabled: true,
      marketing_frequency_cap_hold_hours: null,
      marketing_frequency_cap_max_messages: null,
      marketing_frequency_cap_window_days: null,
      replay_vision_scan_rate_limit_per_day: null,
      replay_vision_scan_team_rate_limit_per_day: null,
      workflow_task_rate_limit_per_day: null,
      workflow_task_team_rate_limit_per_day: null,
    },
  ),
  feature_flag_policy_config: config(
    {
      require_tags: field(Schema.Boolean, bool),
      blocked_hosts: field(Strings, strings),
      blocked_ips: field(Strings, strings),
      allowed_hosts: field(Strings, strings),
      allowed_ips: field(Strings, strings),
    },
    {
      allowed_hosts: [],
      allowed_ips: [],
      blocked_hosts: [],
      blocked_ips: [],
      require_tags: false,
    },
  ),
};
