import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { bucketReplayStore } from "../storage/replay-store.ts";
import { foldedApi } from "../testing/captured.ts";
import { call, onEachDatabase, portableSql } from "../testing/databases.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { addProject } from "../testing/projects.ts";
import { listed, ORG_ID, signedIn } from "../testing/users.ts";

const KEY = "phx_stored_text";
const ISSUE = "0193f6d2-7c1e-7000-8000-0000000000e1";
const AT = "2026-12-01T00:00:00.000Z";

const REFUSED = [
  ["a\0b", "Null characters are not allowed."],
  ["a\uD800b", "Surrogate characters are not allowed: U+D800."],
] as const;

const seed = Effect.gen(function* () {
  yield* addProject("phc_a");
  yield* addKey(KEY, { orgId: ORG_ID, orgName: "Org" });
  yield* portableSql(
    `insert into error_issues (id, project_id, fingerprint, first_seen, last_seen) values ('${ISSUE}', 1, 'f', '${AT}', '${AT}')`,
  );
});

const send = (
  method: "GET" | "PATCH" | "POST",
  path: string,
  body?: Readonly<Record<string, unknown>>,
) => {
  const asUser = path.startsWith("personal_api_keys");
  return call(
    `/api/${path}`,
    {
      method,
      ...(asUser ? {} : { headers: { authorization: `Bearer ${KEY}` } }),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    {
      members: [listed("fixture-owner", "owner")],
      ...(asUser ? { user: signedIn("fixture-owner", "owner") } : {}),
    },
  );
};

const ERRORS = "projects/1/error_tracking";
const release = { version: "1", project: "app" };

const writes = (bad: string) =>
  [
    ["POST", "projects/", { name: bad }],
    ["PATCH", "projects/1/", { name: bad }],
    ["PATCH", "projects/1/", { app_urls: [bad] }],
    ["PATCH", "projects/1/", { extra_settings: { key: [{ [bad]: 1 }] } }],
    ["PATCH", "projects/1/", { has_completed_onboarding_for: bad }],
    ["PATCH", "projects/1/", { logs_settings: { key: bad } }],
    ["PATCH", "projects/1/", { survey_config: { key: bad } }],
    ["PATCH", "projects/1/", { path_cleaning_filters: [bad] }],
    ["PATCH", "projects/1/", { session_recording_url_trigger_config: [bad] }],
    [
      "PATCH",
      "projects/1/",
      { marketing_analytics_config: { sources_map: { key: bad } } },
    ],
    [
      "POST",
      "personal_api_keys/",
      {
        label: bad,
        scopes: ["*"],
        scoped_teams: [],
        scoped_organizations: [],
      },
    ],
    ["POST", "projects/1/dashboards/", { name: bad }],
    ["POST", "projects/1/dashboards/", { description: bad }],
    ["PATCH", "projects/1/dashboards/1/", { name: bad }],
    ["PATCH", "projects/1/dashboards/1/", { tiles: [{ id: 1, color: bad }] }],
    ["POST", "projects/1/insights/", { name: bad }],
    ["POST", "projects/1/insights/", { description: bad }],
    ["POST", "projects/1/insights/", { query: { key: [bad] } }],
    ["PATCH", "projects/1/insights/1/", { description: bad }],
    ["PATCH", "projects/1/insights/1/", { query: { [bad]: 1 } }],
    ["PATCH", `${ERRORS}/issues/${ISSUE}/`, { name: bad }],
    ["PATCH", `${ERRORS}/issues/${ISSUE}/`, { description: bad }],
    ["POST", `${ERRORS}/releases/`, { ...release, version: bad }],
    ["POST", `${ERRORS}/releases/`, { ...release, project: bad }],
    ["POST", `${ERRORS}/releases/`, { ...release, hash_id: bad }],
    ["POST", `${ERRORS}/releases/`, { ...release, metadata: { key: bad } }],
    [
      "POST",
      `${ERRORS}/symbol_sets/bulk_start_upload/`,
      { symbol_sets: [{ chunk_id: bad }] },
    ],
    ["POST", `${ERRORS}/symbol_sets/bulk_check_upload/`, { chunk_ids: [bad] }],
  ] as const;

const inJson = (value: unknown) => encodeURIComponent(JSON.stringify(value));

const searched = (fields: string) =>
  Effect.map(
    send(
      "GET",
      `projects/1/persons/?properties=${encodeURIComponent(`[{"key":"a",${fields}}]`)}`,
    ),
    ({ status }) => status,
  );

const pattern = (value: string) =>
  searched(
    `"operator":"regex","type":"person","value":${JSON.stringify(value)}`,
  );

const READS = [
  "projects/?tags=a%00",
  "projects/1/persons/?search=a%00",
  "projects/1/persons/?email=a%00",
  "projects/1/persons/?distinct_id=a%00",
  `projects/1/persons/?properties=${inJson([{ key: "a", value: "a\0", type: "person" }])}`,
  "projects/1/groups/?group_type_index=0&search=a%00",
  "projects/1/groups/?group_type_index=0&group_key=a%00",
  "projects/1/insights/?short_id=a%00",
  `projects/1/session_recordings/?distinct_ids=${inJson(["a\0"])}`,
  `projects/1/session_recordings/?session_ids=${inJson(["a\0"])}`,
  `${ERRORS}/releases/?version=a%00`,
  `${ERRORS}/releases/?project=a%00`,
];

onEachDatabase("Text that a database can't store", (it) => {
  it.effect.each(REFUSED)("is refused in every write: %j", ([bad, detail]) =>
    Effect.gen(function* () {
      yield* seed;
      for (const [method, path, body] of writes(bad)) {
        const answer = yield* send(method, path, body);
        const sent = `${method} ${path} ${JSON.stringify(body)}`;
        expect(answer.status, sent).toBe(400);
        expect(answer.text, sent).toContain(detail);
      }
    }),
  );

  it.effect("has its own error code, as in Django REST framework", () =>
    Effect.gen(function* () {
      yield* seed;
      const codes = yield* Effect.forEach(REFUSED, ([bad]) =>
        send("PATCH", "projects/1/", { name: bad }),
      );
      expect(codes.map(({ body }) => body)).toMatchObject([
        { code: "null_characters_not_allowed", attr: "name" },
        { code: "surrogate_characters_not_allowed", attr: "name" },
      ]);
    }),
  );

  it.effect("doesn't fail a search with a deeply nested field", () =>
    Effect.gen(function* () {
      yield* seed;
      const deep = `${"[".repeat(10_000)}${"]".repeat(10_000)}`;
      expect(yield* searched(`"value":"b","more":${deep}`)).toBe(200);
      expect(yield* searched(`"value":${deep}`)).toBe(400);
    }),
  );

  it.effect("is repaired in a pattern before the pattern is checked", () =>
    Effect.gen(function* () {
      yield* seed;
      expect(yield* pattern("[a-\0]")).toBe(200);
      expect(yield* pattern("[a-A]")).toBe(400);
    }),
  );

  it.effect("finds nothing when searched for", () =>
    Effect.gen(function* () {
      yield* seed;
      for (const path of READS) {
        const { status, body } = yield* send("GET", path);
        expect(status, path).toBe(200);
        expect(body, path).toMatchObject({ results: [] });
      }
      for (const path of [
        "projects/1/groups/find?group_type_index=0&group_key=a%00",
        `${ERRORS}/releases/hash/a%00`,
      ]) {
        expect((yield* send("GET", path)).status, path).toBe(404);
      }
    }),
  );

  it.effect("is repaired in an event, which is kept", () =>
    Effect.gen(function* () {
      yield* seed;
      const api = yield* foldedApi(bucketReplayStore(memoryBucket()));
      const sent = yield* api.call("/batch/", {
        method: "POST",
        body: JSON.stringify({
          api_key: "phc_a",
          batch: [
            {
              event: "sign\0up",
              distinct_id: "u\0",
              properties: { "k\0": ["v\uD800"], $set: { "plan\0": "p\uD800" } },
            },
            {
              event: "$identify",
              distinct_id: "u\0",
              properties: { $anon_distinct_id: "anon\uD800" },
            },
            {
              event: "$groupidentify",
              distinct_id: "u\0",
              properties: {
                $group_type: "team\0",
                $group_key: "acme\uD800",
                $group_set: { "size\0": "big\0" },
              },
            },
          ],
        }),
      });
      expect(sent.status).toBe(200);
      yield* api.fold;
      const get = (path: string, body?: Readonly<Record<string, unknown>>) =>
        Effect.map(
          api.call(`/api/projects/1/${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: { authorization: `Bearer ${KEY}` },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
          (answer) => answer.body,
        );
      expect(yield* get("persons/?distinct_id=u%00")).toMatchObject({
        results: [
          {
            distinct_ids: ["u\uFFFD", "anon\uFFFD"],
            properties: { "plan\uFFFD": "p\uFFFD" },
          },
        ],
      });
      expect(yield* get("groups/?group_type_index=0")).toMatchObject({
        results: [
          {
            group_key: "acme\uFFFD",
            group_properties: { "size\uFFFD": "big\uFFFD" },
          },
        ],
      });
      const query = "select event, distinct_id from events order by event";
      expect(
        yield* get("query/", { query: { kind: "HogQLQuery", query } }),
      ).toMatchObject({
        results: [
          ["$groupidentify", "u\uFFFD"],
          ["$identify", "u\uFFFD"],
          ["sign\uFFFDup", "u\uFFFD"],
        ],
      });
    }),
  );
});
