import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import type { EveryAppUser } from "@every-app/sdk/server";
import { Effect, Layer, Predicate } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { capture, event } from "../testing/first-run.ts";
import { listed, signedIn } from "../testing/users.ts";

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const OWNER = signedIn("olive", "owner");
const MEMBER = signedIn("mo", "member");

const ask = (
  path: string,
  init: { readonly body?: unknown; readonly user?: EveryAppUser } = {},
) =>
  Effect.map(
    app.call(
      `/api${path}`,
      init.body === undefined
        ? { method: "GET" }
        : { method: "PATCH", body: JSON.stringify(init.body) },
      {
        database: adminLayer,
        user: init.user ?? OWNER,
        members: [listed("olive", "owner"), listed("mo", "member")],
      },
    ),
    ({ status, body }) => ({ status, body }),
  );

const field = (body: unknown, name: string): unknown =>
  Predicate.isObject(body) ? body[name] : undefined;

const refused = (attr: string, code: string, detail: string) => ({
  status: 400,
  body: { type: "validation_error", code, detail, attr },
});

const POSTHOG_FIELDS = `access_control anonymize_ips api_host api_token app_urls
autocapture_exceptions_errors_to_ignore autocapture_exceptions_opt_in autocapture_opt_out
autocapture_web_vitals_allowed_metrics autocapture_web_vitals_opt_in
available_error_tracking_ai_features available_setup_task_ids base_currency business_model
capture_console_log_opt_in capture_dead_clicks capture_performance_opt_in
completed_snippet_onboarding conversations_enabled conversations_settings
cookieless_server_hash_mode created_at customer_analytics_config data_attributes
default_data_theme default_evaluation_contexts_enabled default_modifiers deletion_scheduled_at
effective_membership_level extra_settings feature_flag_confirmation_enabled
feature_flag_confirmation_message feature_flag_policy_config
flag_calls_only_in_flag_evaluations flag_evaluations_mode flags_persistence_default
group_types has_completed_onboarding_for has_group_types heatmaps_opt_in
heatmaps_screenshot_secret home_tab_dashboard human_friendly_comparison_periods id
ingested_event inject_web_apps is_ai_data_processing_approved is_demo
is_pending_deletion live_events_columns live_events_token logo_media_id logs_settings
managed_viewsets marketing_analytics_config modifiers name onboarding_tasks organization
path_cleaning_filters person_display_name_properties person_on_events_querying_enabled
primary_dashboard proactive_tasks_enabled product_description product_intents project_id
realtime_cohorts receive_org_level_activity_logs recording_domains
require_evaluation_contexts revenue_analytics_config session_recording_event_trigger_config
session_recording_linked_flag session_recording_masking_config
session_recording_minimum_duration_milliseconds
session_recording_network_payload_capture_config session_recording_opt_in
session_recording_retention_period session_recording_sample_rate
session_recording_trigger_groups session_recording_trigger_match_type_config
session_recording_url_blocklist_config session_recording_url_trigger_config
session_replay_config survey_config surveys_opt_in tags test_account_filters
test_account_filters_default_checked timezone updated_at user_access_level uuid
web_analytics_pre_aggregated_tables_enabled week_start_day workflows_config`
  .split(/\s+/u)
  .toSorted();

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* query(
      "truncate basin_retention, api_keys, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name, name_key) values ('phc_one', 'one', 'ONE'), ('phc_two', 'two', 'TWO')",
    );
  }).pipe(Effect.provide(adminLayer)),
);

const routeLayer = Layer.merge(adminLayer, app.testApp);

layer(routeLayer, { excludeTestServices: true })(
  "a project's settings (https://github.com/encode/django-rest-framework/blob/3.14.0/rest_framework/fields.py#L1067-L1098, https://github.com/PostHog/drf-exceptions-hog/blob/6f2881e533791f3173b567317e7091b1316d788f/exceptions_hog/handler.py)",
  (it) => {
    it.effect(
      "answers every field PostHog's project has, OpenHawk's own values first (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/posthog/api/project.py)",
      () =>
        Effect.gen(function* test() {
          const { status, body } = yield* ask("/projects/1/");
          expect(status).toBe(200);
          expect(
            Object.keys(Predicate.isObject(body) ? body : {}).toSorted(),
          ).toEqual(POSTHOG_FIELDS);
          const rows = yield* query<{ uuid: string }>(
            "select uuid::text as uuid from projects where id = 1",
          );
          expect(body).toMatchObject({
            uuid: rows[0]?.uuid,
            api_host: "https://openhawk.test",
            effective_membership_level: 8,
            user_access_level: "admin",
            ingested_event: false,
            has_group_types: false,
            group_types: [],
            session_recording_retention_period: "30d",
            session_recording_opt_in: false,
            timezone: "UTC",
            data_attributes: ["data-attr"],
            test_account_filters: [],
            heatmaps_opt_in: null,
            primary_dashboard: null,
            live_events_token: null,
            is_pending_deletion: false,
            revenue_analytics_config: {
              base_currency: "USD",
              events: [],
              filter_test_accounts: false,
            },
          });
          yield* query(
            `insert into group_type_mappings
            (project_id, group_type, group_type_index, created_at)
            values (1, 'company', 0, now())`,
          );
          expect((yield* capture("/e/", event("phc_one", "e"))).status).toBe(
            200,
          );
          expect(
            (yield* ask("/projects/1/", { user: signedIn("ada", "admin") }))
              .body,
          ).toMatchObject({
            effective_membership_level: 8,
            user_access_level: "admin",
          });
          expect(
            (yield* ask("/projects/1/", { user: MEMBER })).body,
          ).toMatchObject({
            effective_membership_level: 1,
            user_access_level: "member",
          });
          expect((yield* ask("/projects/1/")).body).toMatchObject({
            ingested_event: true,
            has_group_types: true,
            group_types: [{ group_type: "company", group_type_index: 0 }],
          });
        }).pipe(Effect.provide(adminLayer)),
    );

    it.effect(
      "stores settings OpenHawk has no feature for, and ignores read-only and unknown fields",
      () =>
        Effect.gen(function* test() {
          const before = field((yield* ask("/projects/1/")).body, "updated_at");
          const patched = yield* ask("/projects/1/", {
            body: {
              timezone: "Europe/Berlin",
              week_start_day: "1",
              session_recording_sample_rate: 0.5,
              capture_dead_clicks: "true",
              data_attributes: "x",
              app_urls: ["https://a.test", null],
              session_recording_retention_period: "90d",
            },
          });
          const stored = {
            timezone: "Europe/Berlin",
            week_start_day: 1,
            session_recording_sample_rate: "0.50",
            capture_dead_clicks: true,
            data_attributes: "x",
            app_urls: ["https://a.test"],
            session_recording_retention_period: "90d",
          };
          expect(patched).toMatchObject({ status: 200, body: stored });
          const after = (yield* ask("/projects/1/")).body;
          expect(after).toMatchObject(stored);
          expect(field(after, "updated_at")).not.toBe(before);
          expect(
            yield* query(
              "select replay_retention_days from projects where id = 1",
            ),
          ).toEqual([{ replay_retention_days: 90 }]);
          const ignored = yield* ask("/projects/1/", {
            body: { uuid: "x", id: 5, bogus: 1 },
          });
          expect(ignored).toEqual({ status: 200, body: after });
          const tagged = yield* ask("/projects/1/", {
            body: { tags: ["Prod ", "b", "prod"] },
          });
          expect(tagged.body).toMatchObject({
            tags: ["b", "prod"],
            updated_at: field(after, "updated_at"),
          });
        }).pipe(Effect.provide(adminLayer)),
    );

    it.effect("merges an analytics config or modifiers key by key", () =>
      Effect.gen(function* test() {
        yield* ask("/projects/1/", {
          body: { revenue_analytics_config: { filter_test_accounts: true } },
        });
        const { body } = yield* ask("/projects/1/", {
          body: { revenue_analytics_config: { base_currency: "EUR" } },
        });
        expect(field(body, "revenue_analytics_config")).toEqual({
          base_currency: "EUR",
          events: [],
          filter_test_accounts: true,
        });
        yield* ask("/projects/1/", {
          body: { modifiers: { personsOnEventsMode: "disabled" } },
        });
        const modified = yield* ask("/projects/1/", {
          body: { modifiers: { bounceRatePageViewMode: "count_pageviews" } },
        });
        expect(field(modified.body, "modifiers")).toEqual({
          personsOnEventsMode: "disabled",
          bounceRatePageViewMode: "count_pageviews",
        });
      }),
    );

    it.effect("answers PostHog's 400s for settings it refuses", () =>
      Effect.gen(function* test() {
        const cases: readonly (readonly [
          object,
          ReturnType<typeof refused>,
        ])[] = [
          [
            { timezone: "Nope/X" },
            refused(
              "timezone",
              "invalid_choice",
              '"Nope/X" is not a valid choice.',
            ),
          ],
          [
            { week_start_day: true },
            refused(
              "week_start_day",
              "invalid_choice",
              '"True" is not a valid choice.',
            ),
          ],
          [
            { capture_dead_clicks: "notbool" },
            refused(
              "capture_dead_clicks",
              "invalid_input",
              "Must be a valid boolean.",
            ),
          ],
          [
            { anonymize_ips: null },
            refused("anonymize_ips", "null", "This field may not be null."),
          ],
          [
            { session_recording_sample_rate: "2" },
            refused(
              "session_recording_sample_rate",
              "max_value",
              "Ensure this value is less than or equal to 1.",
            ),
          ],
          [
            { session_recording_sample_rate: "0.505" },
            refused(
              "session_recording_sample_rate",
              "max_decimal_places",
              "Ensure that there are no more than 2 decimal places.",
            ),
          ],
          [
            { session_recording_sample_rate: "10" },
            refused(
              "session_recording_sample_rate",
              "max_whole_digits",
              "Ensure that there are no more than 1 digits before the decimal point.",
            ),
          ],
          [
            { session_recording_minimum_duration_milliseconds: "abc" },
            refused(
              "session_recording_minimum_duration_milliseconds",
              "invalid_input",
              "A valid integer is required.",
            ),
          ],
          [
            { primary_dashboard: 99_999 },
            refused(
              "primary_dashboard",
              "does_not_exist",
              'Invalid pk "99999" - object does not exist.',
            ),
          ],
          [
            { logo_media_id: "abc" },
            refused("logo_media_id", "invalid_input", "Must be a valid UUID."),
          ],
          [
            { app_urls: [{ url: 1 }] },
            refused("app_urls__0", "invalid_input", "Not a valid string."),
          ],
          [
            { app_urls: [""] },
            refused("app_urls__0", "blank", "This field may not be blank."),
          ],
          [
            { tags: "x" },
            refused(
              "tags",
              "not_a_list",
              'Expected a list of items but got type "str".',
            ),
          ],
          [
            { revenue_analytics_config: "x" },
            refused(
              "revenue_analytics_config__non_field_errors",
              "invalid_input",
              "Invalid data. Expected a dictionary, but got str.",
            ),
          ],
          [
            { modifiers: { bogus: 1 } },
            refused("modifiers", "invalid_input", "Invalid modifier key."),
          ],
          [
            { path_cleaning_filters: [{ alias: "a" }] },
            refused(
              "path_cleaning_filters",
              "invalid_input",
              "A path cleaning rule needs a regex. Remove the rule or give it one.",
            ),
          ],
          [
            { week_start_day: 5, timezone: "bad" },
            refused(
              "timezone",
              "invalid_choice",
              '"bad" is not a valid choice.',
            ),
          ],
          [
            { session_recording_retention_period: null },
            refused(
              "session_recording_retention_period",
              "null",
              "This field may not be null.",
            ),
          ],
        ];
        for (const [body, expected] of cases) {
          expect(
            yield* ask("/projects/1/", { body }),
            JSON.stringify(body),
          ).toEqual(expected);
        }
      }),
    );

    it.effect(
      "keeps PostHog's admin-only settings to admins, and names unique",
      () =>
        Effect.gen(function* test() {
          expect(
            yield* ask("/projects/1/", {
              user: MEMBER,
              body: { timezone: "UTC", logo_media_id: null, tags: [] },
            }),
          ).toEqual({
            status: 403,
            body: {
              type: "authentication_error",
              code: "permission_denied",
              detail:
                "Only project admins can modify these settings: logo_media, timezone",
              attr: null,
            },
          });
          expect(
            yield* ask("/projects/1/", {
              user: MEMBER,
              body: { tags: ["mine"], product_description: "a shop" },
            }),
          ).toMatchObject({
            status: 200,
            body: { tags: ["mine"], product_description: "a shop" },
          });
          expect(
            yield* ask("/projects/1/", { body: { name: " TWO " } }),
          ).toEqual({
            status: 409,
            body: {
              type: "invalid_request",
              code: "conflict",
              detail:
                'There is already a project called "TWO" in this organization. Choose a different name.',
              attr: null,
            },
          });
        }),
    );
  },
);
