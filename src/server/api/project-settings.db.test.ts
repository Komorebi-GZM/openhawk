import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Layer, Schedule, Schema } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import {
  expectRefusals,
  patchProject,
  refused,
} from "../testing/project-patch.ts";
import { listed, ORG_ID } from "../testing/users.ts";
import { ProjectDetail } from "./project-schemas.ts";

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const decodeDetail = Schema.decodeUnknownSync(ProjectDetail);

const ask = (
  path: string,
  init: {
    readonly method?: "GET" | "PATCH";
    readonly key: string;
    readonly body?: unknown;
  },
) =>
  Effect.map(
    app.call(
      `/api${path}`,
      {
        method: init.method ?? "GET",
        headers: { authorization: `Bearer ${init.key}` },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      },
      {
        database: adminLayer,
        members: [listed("olive", "owner"), listed("mel", "member")],
      },
    ),
    ({ status, body }) => ({ status, body }),
  );

const replace = (key: string, to = "team", discard = true) =>
  ask("/projects/1/", {
    key,
    method: "PATCH",
    body: {
      reassign_group_type: {
        index: 0,
        from: "old-0",
        to,
        discard_old_profiles: discard,
      },
    },
  });

const unsupported = (modifier: string) =>
  refused(
    "modifiers",
    "invalid_input",
    `OpenHawk doesn't support this modifier on SQL queries: ${modifier}.`,
  );

const saveFilters = (...filters: readonly object[]) =>
  patchProject({ test_account_filters: filters });

const wrong = (detail: string) => refused(null, "invalid_input", detail);

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* query("truncate api_keys, projects restart identity cascade");
    yield* query(
      "insert into projects (token, name) values ('phc_one', 'one'), ('phc_two', 'two')",
    );
    yield* query(
      `insert into api_keys (name, secret_hash, owner_id, org_id) values ('k', '${yield* hashedKey("phx_owner")}', 'olive', '${ORG_ID}')`,
    );
  }).pipe(Effect.provide(adminLayer)),
);

const routeLayer = Layer.merge(adminLayer, app.testApp);

layer(routeLayer, { excludeTestServices: true })("project settings", (it) => {
  it.effect(
    "lets admins reclaim a full group slot without relabeling old profiles",
    () =>
      Effect.gen(function* () {
        yield* query(
          `insert into api_keys (name, secret_hash, owner_id, org_id) values ('member','${yield* hashedKey("phx_member")}','mel','${ORG_ID}')`,
        );
        yield* query(`insert into group_type_mappings (project_id,group_type_index,group_type,created_at)
        select project, n, 'old-' || n, now() from generate_series(1,2) project cross join generate_series(0,4) n`);
        yield* query(`insert into groups (project_id,group_type_index,group_key,created_at)
        values (1,0,'old',now()),(1,1,'keep',now()),(2,0,'keep',now())`);
        expect((yield* replace("phx_member")).status).toBe(403);
        expect((yield* replace("phx_owner", "team", false)).status).toBe(400);
        expect((yield* replace("phx_owner", "old-1")).status).toBe(400);
        expect(yield* query("select group_key from groups")).toHaveLength(3);
        const result = yield* replace("phx_owner");
        expect(result.status).toBe(200);
        expect(decodeDetail(result.body).group_types).toContainEqual(
          expect.objectContaining({ group_type: "team", group_type_index: 0 }),
        );
        expect((yield* replace("phx_owner", "stale")).status).toBe(400);
        expect(yield* query("select group_key from groups")).toEqual([
          { group_key: "keep" },
          { group_key: "keep" },
        ]);
        expect(
          yield* query(
            "select group_type from group_type_mappings where project_id=2 and group_type_index=0",
          ),
        ).toEqual([{ group_type: "old-0" }]);
      }),
  );

  it.effect(
    "writes only the fields a PATCH sets, so concurrent edits of name and anonymize_ips both land",
    () =>
      Effect.gen(function* test() {
        yield* Effect.all(
          Array.from({ length: 10 }, (_unused, round) =>
            round % 2 === 0
              ? ask("/projects/2/", {
                  method: "PATCH",
                  key: "phx_owner",
                  body: { name: "renamed" },
                })
              : ask("/projects/2/", {
                  method: "PATCH",
                  key: "phx_owner",
                  body: { anonymize_ips: true },
                }),
          ),
          { concurrency: "unbounded" },
        );
        expect(
          decodeDetail((yield* ask("/projects/2/", { key: "phx_owner" })).body),
        ).toMatchObject({ name: "renamed", anonymize_ips: true });
        const sql = yield* PgClient.PgClient;
        const locked = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const rename = yield* Effect.forkChild(
          sql.withTransaction(
            Effect.gen(function* renameElsewhere() {
              yield* sql`update projects set name = 'renamed elsewhere' where id = 2`;
              yield* Deferred.done(locked, Exit.void);
              yield* Deferred.await(release);
            }),
          ),
        );
        yield* Deferred.await(locked);
        const patch = yield* Effect.forkChild(
          ask("/projects/2/", {
            method: "PATCH",
            key: "phx_owner",
            body: { anonymize_ips: false },
          }),
        );
        yield* Effect.repeat(
          query<{
            readonly waiting: string;
          }>(
            "select count(*)::text as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
          ).pipe(Effect.provide(Layer.fresh(adminLayer))),
          {
            schedule: Schedule.spaced("5 millis"),
            until: (rows) => Number(rows[0]?.waiting) > 0,
          },
        );
        yield* Deferred.done(release, Exit.void);
        yield* Fiber.join(rename);
        expect((yield* Fiber.join(patch)).status).toBe(200);
        const [row] = yield* query<{ name: string; anonymize_ips: boolean }>(
          "select name, anonymize_ips from projects where id = 2",
        );
        expect(row).toEqual({
          name: "renamed elsewhere",
          anonymize_ips: false,
        });
      }),
  );

  it.effect("refuses to save a modifier queries can't honor", () =>
    Effect.gen(function* test() {
      const mode = "person_id_no_override_properties_on_events";
      const local = { modifiers: { convertToProjectTimezone: false } };
      yield* expectRefusals([
        [
          { modifiers: { personsOnEventsMode: mode } },
          unsupported(`personsOnEventsMode = "${mode}"`),
        ],
        [
          { ...local, timezone: "Asia/Tokyo" },
          unsupported("convertToProjectTimezone = false"),
        ],
      ]);
      for (const modifiers of [
        { cookielessTrafficIsRegular: "sometimes" },
        { customBotDefinitions: [{ id: "bot" }] },
        { customChannelTypeRules: {} },
      ]) {
        expect(yield* patchProject({ modifiers })).toMatchObject({
          status: 400,
          body: { code: "invalid_input", attr: "modifiers" },
        });
      }
      expect(yield* patchProject(local)).toMatchObject({
        status: 200,
        body: local,
      });
      yield* expectRefusals([
        [
          { timezone: "Asia/Tokyo" },
          unsupported("convertToProjectTimezone = false"),
        ],
      ]);
    }),
  );

  it.effect("refuses errors to ignore that aren't a short list of text", () =>
    Effect.gen(function* test() {
      const name = "autocapture_exceptions_errors_to_ignore";
      const tooLong = wrong(
        `Field ${name} must be less than 300 characters. Complex config should be provided in posthog-js initialization.`,
      );
      yield* expectRefusals([
        [
          { [name]: "ResizeObserver" },
          wrong(`Must provide a list for field: ${name}.`),
        ],
        [{ [name]: null }, wrong(`Must provide a list for field: ${name}.`)],
        [
          { [name]: ["ResizeObserver", 42] },
          wrong(`Must provide a list of strings to field: ${name}.`),
        ],
        [{ [name]: ["a".repeat(297)] }, tooLong],
        [{ [name]: ["a".repeat(146), "b".repeat(147)] }, tooLong],
        [{ [name]: ["é".repeat(50)] }, tooLong],
      ]);
      const kept = { [name]: ["a".repeat(146), "b".repeat(146)] };
      expect(yield* patchProject(kept)).toMatchObject({
        status: 200,
        body: kept,
      });
    }),
  );

  it.effect("refuses a test account rule that no search could apply", () =>
    Effect.gen(function* test() {
      const staff = {
        type: "person",
        key: "email",
        operator: "not_icontains",
        value: "@x.test",
      };
      const kept = [
        staff,
        { key: "$host", value: ["localhost"], operator: "is_not" },
        { key: "$host", value: "localhost" },
        { type: "cohort", key: "id", value: 4, operator: "not_in" },
        { type: "hogql", key: "properties.plan = 'free'" },
        {},
      ];
      const body = { test_account_filters: kept };
      expect(yield* saveFilters(...kept)).toMatchObject({ status: 200, body });
      for (const wrongFilter of [
        { ...staff, operator: "equals_typo" },
        { ...staff, operator: undefined },
        { ...staff, key: undefined },
        { ...staff, type: "persn" },
        { ...staff, value: { is: "x" } },
        { key: "$host", operator: "equals_typo", value: "x" },
        { type: "cohort", key: "id", value: "staff" },
      ]) {
        expect((yield* saveFilters(staff, wrongFilter)).status).toBe(400);
      }
      expect(yield* patchProject({})).toMatchObject({ status: 200, body });
    }),
  );

  it.effect("keeps a test account rule as it was sent", () =>
    Effect.gen(function* test() {
      const kept = [
        { type: "cohort", key: "id", value: "4", cohort_name: "Staff" },
        { type: "flag", key: "1", value: true },
        { type: "element", key: "text", operator: "exact", value: "Buy" },
        {
          type: "group",
          key: "name",
          label: "Name",
          operator: "is_set",
          group_type_index: 0,
          group_key_names: { acme: "Acme" },
        },
      ];
      const body = { test_account_filters: kept };
      expect(yield* saveFilters(...kept)).toMatchObject({ status: 200, body });
      expect(yield* patchProject({})).toMatchObject({ status: 200, body });
    }),
  );

  it.effect("refuses a test account rule with fields it doesn't have", () =>
    Effect.gen(function* test() {
      const rule = { key: "$host", value: "localhost" };
      const cohort = { type: "cohort", key: "id", value: 4 };
      for (const wrongFilter of [
        { ...rule, note: "Office" },
        { ...rule, label: 5 },
        { ...rule, group_type_index: 0 },
        { ...cohort, note: "Office" },
        { ...cohort, value: "4.5" },
        {
          type: "group",
          key: "name",
          operator: "is_set",
          group_type_index: "a",
        },
        { type: "element", key: "class", operator: "exact", value: "Buy" },
        { type: "flag", key: "1", value: true, operator: "exact" },
        { type: "empty", key: "$host" },
      ]) {
        const { status } = yield* saveFilters(wrongFilter);
        expect(status, JSON.stringify(wrongFilter)).toBe(400);
      }
    }),
  );

  it.effect("keeps only behavioral rules that PostHog can read", () =>
    Effect.gen(function* test() {
      const least = {
        type: "behavioral",
        key: "signed up",
        value: "performed_event",
        event_type: "events",
      };
      const full = {
        ...least,
        key: "7",
        value: "performed_event_multiple",
        event_type: "actions",
        event_filters: [
          { key: "plan", value: "free" },
          { type: "person", key: "email", operator: "is_set" },
          { type: "element", key: "text", operator: "exact", value: "Buy" },
          { type: "feature", key: "$feature/a", operator: "exact", value: "b" },
          { type: "hogql", key: "properties.plan = 'free'" },
        ],
        explicit_datetime: "-30d",
        explicit_datetime_to: "-1d",
        label: "Bought",
        negation: true,
        operator: "gte",
        operator_value: 3,
        time_interval: "week",
        time_value: 2,
      };
      const kept = [
        least,
        full,
        {
          ...least,
          event_filters: null,
          explicit_datetime: null,
          explicit_datetime_to: null,
          label: null,
          negation: null,
          operator: null,
          operator_value: null,
          time_interval: null,
          time_value: null,
        },
      ];
      expect(yield* saveFilters(...kept)).toMatchObject({
        status: 200,
        body: { test_account_filters: kept },
      });
      for (const wrongPart of [
        { key: undefined },
        { key: 7 },
        { value: undefined },
        { value: null },
        { value: "stopped_performing_event" },
        { event_type: undefined },
        { event_type: null },
        { event_type: "event" },
        { event_filters: { key: "plan" } },
        { event_filters: [{ type: "cohort", key: "id", value: 4 }] },
        { event_filters: [least] },
        { event_filters: [{ key: "plan", note: "Free" }] },
        { explicit_datetime: 30 },
        { explicit_datetime_to: 1 },
        { label: 5 },
        { negation: "never" },
        { operator: "at_least" },
        { operator_value: 2.5 },
        { time_interval: "hour" },
        { time_value: "two" },
        { note: "Office" },
      ]) {
        const { status } = yield* saveFilters({ ...full, ...wrongPart });
        expect(status, JSON.stringify(wrongPart)).toBe(400);
      }
    }),
  );
});
