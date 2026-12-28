import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Predicate } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import {
  expectRefusals,
  patchProject,
  refused,
  resetOneProject,
  storedConfig,
} from "../testing/project-patch.ts";

const UTM = "workflows_config__email_utm_params";
const GOALS = "marketing_analytics_config__conversion_goals";

const utm = (value: unknown) => ({
  workflows_config: { email_utm_params: value },
});

const goals = (value: unknown) => ({
  marketing_analytics_config: { conversion_goals: value },
});

const badGoal = (detail: string) => refused(GOALS, "invalid_input", detail);

const GOAL = {
  kind: "EventsNode",
  event: "signup",
  name: "signup",
  conversion_goal_id: "g1",
  conversion_goal_name: "Signups",
  schema_map: {},
};

const ACTION = {
  kind: "ActionsNode",
  id: 5,
  name: "Paid",
  conversion_goal_id: "g2",
  conversion_goal_name: "Payments",
  schema_map: { utm_campaign_name: "campaign" },
};

beforeEach(() => resetOneProject);

const routeLayer = Layer.merge(adminLayer, testApp);

layer(routeLayer, { excludeTestServices: true })(
  "a project's email UTM parameters and conversion goals",
  (it) => {
    it.effect(
      "refuses email UTM parameters as PostHog does (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/posthog/api/team/team_config.py#L227-L256)",
      () =>
        expectRefusals([
          [
            utm("x"),
            refused(
              `${UTM}__non_field_errors`,
              "invalid_input",
              "Invalid data. Expected a dictionary, but got str.",
            ),
          ],
          [
            utm([]),
            refused(
              `${UTM}__non_field_errors`,
              "invalid_input",
              "Invalid data. Expected a dictionary, but got list.",
            ),
          ],
          [utm(null), refused(UTM, "null", "This field may not be null.")],
          [
            utm({ utm_bogus: "a" }),
            refused(UTM, "invalid_input", "Unknown UTM parameters: utm_bogus."),
          ],
          [
            utm({ utm_source: true }),
            refused(
              `${UTM}__utm_source`,
              "invalid_input",
              "Not a valid string.",
            ),
          ],
          [
            utm({ utm_source: {} }),
            refused(
              `${UTM}__utm_source`,
              "invalid_input",
              "Not a valid string.",
            ),
          ],
          [
            utm({ utm_source: null }),
            refused(
              `${UTM}__utm_source`,
              "null",
              "This field may not be null.",
            ),
          ],
          [
            utm({ utm_source: "a".repeat(501) }),
            refused(
              `${UTM}__utm_source`,
              "max_length",
              "Ensure this field has no more than 500 characters.",
            ),
          ],
        ]),
    );

    it.effect("refuses settings the project detail couldn't read back", () =>
      expectRefusals([
        [
          {
            customer_analytics_config: {
              account_group_type_index: "9007199254740993",
            },
          },
          refused(
            "customer_analytics_config__account_group_type_index",
            "invalid_input",
            "A valid integer is required.",
          ),
        ],
        [
          { workflows_config: { default_email_integration_id: 1e20 } },
          refused(
            "workflows_config__default_email_integration_id",
            "invalid_input",
            "A valid integer is required.",
          ),
        ],
        [
          { marketing_analytics_config: { sources_map: [] } },
          refused(
            "marketing_analytics_config__sources_map",
            "invalid_input",
            "Must provide a dictionary.",
          ),
        ],
        [
          { marketing_analytics_config: { campaign_name_mappings: "x" } },
          refused(
            "marketing_analytics_config__campaign_name_mappings",
            "invalid_input",
            "Must provide a dictionary.",
          ),
        ],
        [
          { marketing_analytics_config: { custom_source_mappings: null } },
          refused(
            "marketing_analytics_config__custom_source_mappings",
            "null",
            "This field may not be null.",
          ),
        ],
        [
          { cookieless_server_hash_mode: 1 },
          refused(
            "cookieless_server_hash_mode",
            "unsupported",
            "Cookieless server hash mode isn't supported. Only 0 is allowed.",
          ),
        ],
        [
          { cookieless_server_hash_mode: 3 },
          refused(
            "cookieless_server_hash_mode",
            "invalid_choice",
            '"3" is not a valid choice.',
          ),
        ],
      ]),
    );

    it.effect("still stores safe integers, dictionaries and hash mode 0", () =>
      Effect.gen(function* test() {
        const stored = storedConfig(
          "marketing_analytics_config",
          "campaign_field_preferences",
        );
        expect(
          yield* stored({
            marketing_analytics_config: {
              campaign_field_preferences: { google: "name" },
            },
          }),
        ).toEqual([200, { google: "name" }]);
        const index = storedConfig(
          "customer_analytics_config",
          "account_group_type_index",
        );
        expect(
          yield* index({
            customer_analytics_config: { account_group_type_index: 2 },
          }),
        ).toEqual([200, 2]);
        const { status, body } = yield* patchProject({
          cookieless_server_hash_mode: 0,
        });
        expect([
          status,
          Predicate.isObject(body) && body["cookieless_server_hash_mode"],
        ]).toEqual([200, 0]);
      }),
    );

    it.effect(
      "stores email UTM parameters trimmed, as text, without blank ones",
      () =>
        Effect.gen(function* test() {
          const stored = storedConfig("workflows_config", "email_utm_params");
          expect(yield* stored(utm({ utm_source: 1 }))).toEqual([
            200,
            { utm_source: "1" },
          ]);
          expect(yield* stored(utm({ utm_source: "" }))).toEqual([200, {}]);
          expect(yield* stored(utm({ utm_source: "  news  " }))).toEqual([
            200,
            { utm_source: "news" },
          ]);
          expect(
            yield* stored(utm({ utm_source: "posthog", utm_medium: "email" })),
          ).toEqual([200, { utm_source: "posthog", utm_medium: "email" }]);
        }),
    );

    it.effect(
      "refuses conversion goals PostHog's model refuses, with a 400 in place of its 500 (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/posthog/models/team/team_marketing_analytics_config.py#L203-L275)",
      () =>
        expectRefusals([
          [goals(null), refused(GOALS, "null", "This field may not be null.")],
          [goals("x"), badGoal("conversion_goals must be a list")],
          [goals({ goal: 1 }), badGoal("conversion_goals must be a list")],
          [
            goals([1]),
            badGoal("Conversion goal must be a dictionary, got <class 'int'>"),
          ],
          [
            goals([{}]),
            badGoal(
              "Conversion goal name must be a string, got <class 'NoneType'>",
            ),
          ],
          [
            goals([{ ...GOAL, name: 1 }]),
            badGoal("Conversion goal name must be a string, got <class 'int'>"),
          ],
          [
            goals([{ kind: "EventsNode", name: "s" }]),
            badGoal(
              "Conversion goal schema_map must be a dictionary, got <class 'NoneType'>",
            ),
          ],
          [
            goals([{ ...GOAL, kind: "Bogus" }]),
            badGoal(
              "Conversion goal kind must be one of EventsNode, ActionsNode or DataWarehouseNode, got Bogus",
            ),
          ],
          [
            goals([{ ...GOAL, id: 5 }]),
            badGoal("Conversion goal id must be a string, got <class 'int'>"),
          ],
          [
            goals([{ ...GOAL, id: true }]),
            badGoal("Conversion goal id must be a string, got <class 'bool'>"),
          ],
          [
            goals([
              {
                ...GOAL,
                kind: "DataWarehouseNode",
                id: {},
                id_field: "id",
                distinct_id_field: "d",
                table_name: "t",
                timestamp_field: "ts",
              },
            ]),
            badGoal("Conversion goal id must be a string, got <class 'dict'>"),
          ],
          [
            goals([{ ...ACTION, id: "x" }]),
            badGoal(
              "Conversion goal id must be convertible to an integer, got <class 'str'>",
            ),
          ],
          [
            goals([{ ...GOAL, kind: "DataWarehouseNode", id: "t" }]),
            badGoal(
              "DataWarehouseNode conversion goal must have an 'id_field' field",
            ),
          ],
          [
            goals([GOAL, { ...GOAL, conversion_goal_id: "g2" }]),
            badGoal(
              "Conversion goal names must be unique. Duplicate names: Signups",
            ),
          ],
        ]),
    );

    it.effect(
      "refuses a conversion goal without the fields PostHog's spec requires",
      () =>
        Effect.gen(function* test() {
          const { status, body } = yield* patchProject(
            goals([{ kind: "EventsNode", name: "s", schema_map: {} }]),
          );
          const detail = Predicate.isObject(body) ? body["detail"] : undefined;
          expect([status, Predicate.isObject(body) && body["attr"]]).toEqual([
            400,
            GOALS,
          ]);
          expect(String(detail)).toContain("conversion_goal_id");
        }),
    );

    it.effect(
      "stores conversion goals as PostHog does: an empty value as [], an action id as an integer",
      () =>
        Effect.gen(function* test() {
          const stored = storedConfig(
            "marketing_analytics_config",
            "conversion_goals",
          );
          expect(yield* stored(goals(""))).toEqual([200, []]);
          expect(yield* stored(goals({}))).toEqual([200, []]);
          expect(
            yield* stored(
              goals([
                { ...ACTION, id: "5" },
                { ...GOAL, extra: 1 },
              ]),
            ),
          ).toEqual([200, [ACTION, GOAL]]);
          expect(yield* stored(goals([{ ...ACTION, id: true }]))).toEqual([
            200,
            [{ ...ACTION, id: 1 }],
          ]);
          expect(yield* stored(goals([{ ...GOAL, id: [] }]))).toEqual([
            200,
            [GOAL],
          ]);
        }),
    );

    it.effect(
      "checks only names that are non-empty strings for duplicates, as PostHog's check can only refuse those",
      () =>
        expectRefusals([
          [
            goals([
              { ...GOAL, conversion_goal_name: [] },
              { ...GOAL, conversion_goal_id: "g2", conversion_goal_name: [] },
            ]),
            badGoal(
              'Conversion goal 1 doesn\'t match EventsNode: Expected string at ["conversion_goal_name"]',
            ),
          ],
          [
            goals([
              { ...GOAL, conversion_goal_name: 7 },
              { ...GOAL, conversion_goal_id: "g2", conversion_goal_name: "7" },
            ]),
            badGoal(
              'Conversion goal 1 doesn\'t match EventsNode: Expected string at ["conversion_goal_name"]',
            ),
          ],
        ]),
    );
  },
);
