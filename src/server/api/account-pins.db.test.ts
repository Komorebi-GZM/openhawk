import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import {
  expectRefusals,
  refused,
  resetOneProject,
  storedConfig,
} from "../testing/project-patch.ts";

const ROLE = "0190a3b2-0000-7000-8000-000000000001";
const ATTR = "customer_analytics_config__default_pinned_properties";
const ROLE_ATTR = "customer_analytics_config__role_default_pinned_properties";
const REQUIRED =
  "ErrorDetail(string='This field is required.', code='required')";

const pins = (value: unknown) => ({
  customer_analytics_config: { default_pinned_properties: value },
});

const roles = (value: unknown) => ({
  customer_analytics_config: { role_default_pinned_properties: value },
});

const unresolved = (detail: string) => refused(null, "invalid_input", detail);

beforeEach(() => resetOneProject);

const routeLayer = Layer.merge(adminLayer, testApp);

layer(routeLayer, { excludeTestServices: true })(
  "a project's pinned account properties",
  (it) => {
    it.effect(
      "refuses a pin list's shape as PostHog's first pass does (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/posthog/api/team/team_serializer.py#L443-L451, https://github.com/PostHog/drf-exceptions-hog/blob/6f2881e533791f3173b567317e7091b1316d788f/exceptions_hog/handler.py#L140-L151)",
      () =>
        expectRefusals([
          [
            pins("x"),
            refused(
              `${ATTR}__non_field_errors`,
              "not_a_list",
              'Expected a list of items but got type "str".',
            ),
          ],
          [pins(null), refused(ATTR, "null", "This field may not be null.")],
          [
            pins([1]),
            refused(
              ATTR,
              "{'non_field_errors': ['invalid']}",
              "{'non_field_errors': [ErrorDetail(string='Invalid data. Expected a dictionary, but got int.', code='invalid')]}",
            ),
          ],
          [
            pins([{ id: "a", kind: "bogus" }]),
            refused(
              ATTR,
              "{'kind': ['invalid_choice']}",
              `{'kind': [ErrorDetail(string='"bogus" is not a valid choice.', code='invalid_choice')]}`,
            ),
          ],
          [
            pins([{ id: "a".repeat(65), kind: "bogus" }, 3]),
            refused(
              ATTR,
              "{'kind': ['invalid_choice'], 'id': ['max_length']}",
              `{'kind': [ErrorDetail(string='"bogus" is not a valid choice.', code='invalid_choice')], 'id': [ErrorDetail(string='Ensure this field has no more than 64 characters.', code='max_length')]}`,
            ),
          ],
          [
            pins([
              { id: "name", kind: "account_field" },
              { id: "a", kind: "bogus" },
            ]),
            refused(ATTR, "{}", "{}"),
          ],
          [
            pins([{ id: "", kind: "account_field" }]),
            refused(
              ATTR,
              "{'id': ['blank']}",
              "{'id': [ErrorDetail(string='This field may not be blank.', code='blank')]}",
            ),
          ],
          [
            roles([{ role_id: "x", pinned_properties: [] }]),
            refused(
              ROLE_ATTR,
              "{'role_id': ['invalid']}",
              "{'role_id': [ErrorDetail(string='Must be a valid UUID.', code='invalid')]}",
            ),
          ],
          [
            roles([{ role_id: ROLE, pinned_properties: "x" }]),
            refused(
              ROLE_ATTR,
              "{'pinned_properties': {'non_field_errors': ['not_a_list']}}",
              `{'pinned_properties': {'non_field_errors': [ErrorDetail(string='Expected a list of items but got type "str".', code='not_a_list')]}}`,
            ),
          ],
        ]),
    );

    it.effect(
      "refuses a missing pin field as PostHog's full config check does",
      () =>
        expectRefusals([
          [
            pins([{}, { id: "a" }]),
            refused(
              "customer_analytics_config",
              "invalid_input",
              `default_pinned_properties: {'kind': [${REQUIRED}], 'id': [${REQUIRED}]}. default_pinned_properties: {'kind': [${REQUIRED}]}`,
            ),
          ],
          [
            roles([{ role_id: ROLE, pinned_properties: [{ id: "a" }] }]),
            refused(
              "customer_analytics_config",
              "invalid_input",
              `role_default_pinned_properties: {'pinned_properties': [{'kind': [${REQUIRED}]}]}`,
            ),
          ],
        ]),
    );

    it.effect(
      "refuses pins to definitions and roles OpenHawk doesn't have, as PostHog does for a project without them (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/products/customer_analytics/backend/logic/account_property_pins.py#L59-L101)",
      () =>
        expectRefusals([
          [
            pins([{ id: "plan", kind: "custom_property" }]),
            unresolved(
              "default_pinned_properties: Item 1 must reference a definition by UUID.",
            ),
          ],
          [
            pins([{ id: ROLE.toUpperCase(), kind: "custom_property" }]),
            unresolved(
              "default_pinned_properties: Item 1 custom property was not found in this project.",
            ),
          ],
          [
            pins([{ id: 5, kind: "account_field" }]),
            unresolved(
              "default_pinned_properties: Item 1 is not an account field that can be pinned.",
            ),
          ],
          [
            pins([
              { id: "name", kind: "account_field" },
              { id: "name", kind: "account_field" },
            ]),
            unresolved("default_pinned_properties: Item 2 duplicates item 1."),
          ],
          [
            pins(
              Array.from({ length: 51 }, () => ({
                id: "name",
                kind: "account_field",
              })),
            ),
            unresolved(
              "default_pinned_properties: Pin at most 50 account properties.",
            ),
          ],
          [
            roles([
              { role_id: ROLE, pinned_properties: [] },
              { role_id: ROLE, pinned_properties: [] },
            ]),
            unresolved(
              "role_default_pinned_properties: Each role can appear only once.",
            ),
          ],
          [
            {
              customer_analytics_config: {
                default_pinned_properties: [{ id: "x", kind: "account_field" }],
                role_default_pinned_properties: [
                  { role_id: ROLE, pinned_properties: [] },
                ],
              },
            },
            unresolved(
              `default_pinned_properties: Item 1 is not an account field that can be pinned.. role_default_pinned_properties: Roles not found in this organization: ${ROLE}.`,
            ),
          ],
        ]),
    );

    it.effect("stores an account field pin trimmed, without unknown keys", () =>
      Effect.gen(function* test() {
        const stored = storedConfig(
          "customer_analytics_config",
          "default_pinned_properties",
        );
        expect(
          yield* stored(
            pins([{ id: " stripe_customer_id ", kind: "account_field", x: 1 }]),
          ),
        ).toEqual([200, [{ kind: "account_field", id: "stripe_customer_id" }]]);
        expect(yield* stored(roles([]))).toEqual([
          200,
          [{ kind: "account_field", id: "stripe_customer_id" }],
        ]);
      }),
    );
  },
);
