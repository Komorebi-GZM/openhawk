import { beforeAll, describe, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import {
  adminLayer,
  adminQuery,
  SEED_TIMEOUT_MS,
} from "../testing/admin-database.ts";
import {
  addToolEvents,
  answer,
  call,
  issueOf,
  refusal,
  seedTools,
  sinkLayer,
} from "../testing/tools.ts";

const list = (args: Record<string, unknown>) =>
  Effect.map(
    answer("query_error_tracking_issues_list", {
      project_id: 1,
      ...args,
    }),
    Schema.decodeUnknownSync(
      Schema.Struct({
        results: Schema.Array(
          Schema.Struct({
            name: Schema.NullOr(Schema.String),
            aggregations: Schema.Unknown,
          }),
        ),
        hasMore: Schema.Boolean,
        nextOffset: Schema.optional(Schema.Finite),
      }),
    ),
  );

const names = (args: Record<string, unknown>) =>
  Effect.map(list(args), ({ results }) => results.map(({ name }) => name));

const sampled = (args: Record<string, unknown>) =>
  Effect.flatMap(issueOf(1), (issueId) =>
    answer("query_error_tracking_issue_events", {
      project_id: 1,
      issueId,
      dateRange: { date_from: "-7d", date_to: "2100-01-01" },
      ...args,
    }),
  );

beforeAll(() => seedTools, SEED_TIMEOUT_MS);

layer(Layer.merge(adminLayer, sinkLayer), { excludeTestServices: true })(
  "OpenHawk's error tracking tools",
  (it) => {
    describe("error_tracking_issues_partial_update", () => {
      it.effect("writes the fields HTTP writes, checked the same way", () =>
        Effect.gen(function* test() {
          const id = yield* issueOf(1);
          const update = (fields: Record<string, unknown>) =>
            answer("error_tracking_issues_partial_update", {
              project_id: 1,
              id,
              ...fields,
            });
          expect(
            yield* update({
              severity: "high",
              name: "  Checkout fails ",
              description: "on submit",
            }),
          ).toMatchObject({
            severity: "high",
            name: "Checkout fails",
            description: "on submit",
          });
          expect(
            yield* update({
              status: "resolved",
              resolved_until: "new_release",
            }),
          ).toMatchObject({
            status: "resolved",
            resolved_until: "new_release",
          });
          expect(
            yield* update({ resolved_until: null, name: null }),
          ).toMatchObject({
            status: "resolved",
            resolved_until: "new_release",
            name: null,
            severity: "high",
          });
          expect(
            yield* refusal("error_tracking_issues_partial_update", {
              project_id: 1,
              id,
              status: "active",
              resolved_until: "next_occurrence",
            }),
          ).toBe("resolved_until: Send it together with status resolved.");
          expect(
            yield* refusal("error_tracking_issues_partial_update", {
              project_id: 1,
              id,
              description: "a\u0000",
            }),
          ).toBe("description: Null characters are not allowed.");
          expect(
            yield* update({
              status: "active",
              severity: null,
              name: "issue-p1",
              description: null,
            }),
          ).toMatchObject({
            status: "active",
            severity: null,
            resolved_until: null,
          });
        }),
      );
    });

    describe("the release tools", () => {
      it.effect("leave out team_id, and show unset metadata as null", () =>
        Effect.gen(function* test() {
          yield* adminQuery(
            `insert into error_tracking_releases (project_id, hash_id, version, project)
              values (1, 'hash-bare', '0.9.0', 'web')`,
          );
          const listed = yield* answer("error_tracking_releases_list", {
            project_id: 1,
            version: "0.9.0",
          });
          expect(listed).toMatchObject({
            count: 1,
            results: [{ hash_id: "hash-bare", metadata: null }],
          });
          expect(JSON.stringify(listed)).not.toContain("team_id");
          const [row] = yield* adminQuery(
            "select id::text as id from error_tracking_releases where hash_id = 'hash-bare'",
          );
          const got = yield* answer("error_tracking_releases_retrieve", {
            project_id: 1,
            id: String(row?.["id"]),
          });
          expect(got).toMatchObject({ version: "0.9.0", metadata: null });
          expect(got).not.toHaveProperty("team_id");
          const all = yield* answer("error_tracking_releases_list", {
            project_id: 1,
          });
          expect(JSON.stringify(all)).not.toContain("team_id");
          yield* adminQuery(
            "delete from error_tracking_releases where hash_id = 'hash-bare'",
          );
        }),
      );
    });

    describe("query_error_tracking_issue_events", () => {
      it.effect("returns 1 event by default and at most 20", () =>
        Effect.gen(function* test() {
          const id = yield* issueOf(1);
          const restore = addToolEvents(25);
          try {
            const page = (limit?: number, offset?: number) =>
              answer("query_error_tracking_issue_events", {
                project_id: 1,
                issueId: id,
                ...(limit === undefined ? {} : { limit }),
                ...(offset === undefined ? {} : { offset }),
              }).pipe(
                Effect.map((value) =>
                  Schema.decodeUnknownSync(
                    Schema.Struct({ results: Schema.Array(Schema.Unknown) }),
                  )(value),
                ),
              );
            expect((yield* page()).results).toHaveLength(1);
            expect((yield* page(20)).results).toHaveLength(20);
            expect((yield* page(20, 20)).results).toHaveLength(6);
            expect(
              yield* call("query_error_tracking_issue_events", {
                project_id: 1,
                issueId: id,
                limit: 21,
              }),
            ).toHaveProperty("error");
          } finally {
            restore();
          }
        }),
      );
    });

    describe("query_error_tracking_issues_list", () => {
      it.effect("counts, orders, filters and pages issues over the range", () =>
        Effect.gen(function* test() {
          yield* adminQuery(
            `insert into error_issues (project_id, fingerprint, name, description, first_seen, last_seen)
              values (1, 'fp-pay', 'PayError', 'd', now() - interval '20 days', now())`,
          );
          const restore = addToolEvents(3, {
            fingerprint: "fp-pay",
            session_id: "0193f6d2-7c1e-7000-8000-00000000aaaa",
            properties: JSON.stringify({
              $exception_list: [{ type: "PayError", value: "no" }],
              $exception_types: ["PayError"],
              $exception_values: ["total was $4.50 (EUR)"],
              $exception_sources: ["src/pay.ts"],
              $exception_functions: ["charge"],
              email: String.raw`shop\pay@example.com`,
              $lib: "posthog-js",
              $current_url: "https://shop.test/pay?step=2",
            }),
          });
          try {
            const first = yield* list({ limit: 1 });
            expect(first).toEqual({
              results: [
                {
                  name: "PayError",
                  aggregations: { occurrences: 3, users: 1, sessions: 1 },
                },
              ],
              hasMore: true,
              nextOffset: 1,
            });
            expect(yield* names({ limit: 1, offset: 1 })).toEqual(["issue-p1"]);
            expect(yield* names({ orderDirection: "ASC" })).toEqual([
              "issue-p1",
              "PayError",
            ]);
            expect(yield* names({ orderBy: "first_seen" })).toEqual([
              "issue-p1",
              "PayError",
            ]);
            expect(yield* names({ firstSeenAfter: "-7d" })).toEqual([
              "issue-p1",
            ]);
            expect(yield* names({ status: "resolved" })).toEqual([]);
            const newer = addToolEvents(1, {
              fingerprint: "fp-pay",
              timestamp: new Date(Date.now() + 500).toISOString(),
              properties: JSON.stringify({ $lib: "posthog-python" }),
            });
            const kept = yield* answer("query_error_tracking_issues_list", {
              project_id: 1,
              library: "posthog-js",
              dateRange: { date_from: "-7d", date_to: "2100-01-01" },
            });
            newer();
            const older = addToolEvents(1, {
              fingerprint: "fp-pay",
              timestamp: new Date(Date.now() - 20 * 86_400_000).toISOString(),
            });
            const occurrences = (dateRange: Record<string, unknown>) =>
              Effect.map(
                list({ fingerprint: "fp-pay", dateRange }),
                ({ results }) => results.map((row) => row.aggregations),
              );
            const everything = yield* occurrences({ date_from: "all" });
            const weekBefore = yield* occurrences({
              date_from: "-30d",
              date_to: new Date(Date.now() - 15 * 86_400_000).toISOString(),
            });
            older();
            expect(everything).toMatchObject([{ occurrences: 4 }]);
            expect(weekBefore).toMatchObject([{ occurrences: 1 }]);
            expect(kept).toMatchObject({
              results: [{ library: "posthog-js", source: "src/pay.ts" }],
            });
            for (const match of [
              { searchQuery: "$4.50 (eur)" },
              { searchQuery: String.raw`SHOP\pay` },
              { searchQuery: "PAYERROR charge" },
              { filePath: "src/pay.ts" },
              { url: "/pay?step=2" },
              { library: ["posthog-js", "web"] },
              { fingerprint: "fp-pay" },
            ]) {
              expect(yield* names(match), JSON.stringify(match)).toEqual([
                "PayError",
              ]);
            }
            for (const miss of [
              { searchQuery: "$4x50" },
              { searchQuery: "PayError refund" },
              { filePath: "src/payxts" },
              { url: "/pa.*" },
            ]) {
              expect(yield* names(miss), JSON.stringify(miss)).toEqual([]);
            }
          } finally {
            restore();
            yield* adminQuery(
              "delete from error_issues where fingerprint = 'fp-pay'",
            );
          }
        }),
      );
    });

    describe("query_error_tracking_issue_events's stack traces", () => {
      it.effect(
        "are left out until asked for, then hold the app's frames",
        () =>
          Effect.gen(function* test() {
            const app = { function: "charge", filename: "a.ts", in_app: true };
            const restore = addToolEvents(2, {
              timestamp: new Date(Date.now() + 1000).toISOString(),
              properties: JSON.stringify({
                $exception_list: [
                  {
                    type: "PayError",
                    value: "no",
                    stacktrace: {
                      type: "resolved",
                      frames: [{ function: "vendor", in_app: false }, app],
                    },
                  },
                ],
              }),
            });
            try {
              expect(JSON.stringify(yield* sampled({}))).not.toContain(
                "charge",
              );
              const shown = yield* sampled({
                include: ["stacktrace"],
                limit: 2,
              });
              expect(shown).toMatchObject({
                results: [
                  {
                    properties: {
                      $exception_list: [
                        {
                          stacktrace: {
                            frames: [
                              { mangled_name: "charge", source: "a.ts" },
                            ],
                          },
                        },
                      ],
                    },
                  },
                  {
                    properties: {
                      $exception_list: [
                        { stacktrace: { same_as_exception: 0 } },
                      ],
                    },
                  },
                ],
              });
              expect(JSON.stringify(shown)).not.toContain("vendor");
              expect(
                JSON.stringify(
                  yield* sampled({
                    include: ["stacktrace"],
                    onlyAppFrames: false,
                  }),
                ),
              ).toContain("vendor");
            } finally {
              restore();
            }
          }),
      );
    });
  },
);

layer(Layer.merge(adminLayer, sinkLayer), { excludeTestServices: true })(
  "renaming an issue after a deletion",
  (it) => {
    it.effect("saves a name with the text version the issue tool shows", () =>
      Effect.gen(function* test() {
        const id = yield* issueOf(1);
        const named = { project_id: 1, id, name: "Renamed" };
        yield* adminQuery(
          "insert into basin_identity_state (project_id, head, erasure_epoch) values (1, 1, 1) on conflict (project_id) do update set erasure_epoch = 1",
        );
        expect(
          yield* refusal("error_tracking_issues_partial_update", named),
        ).toContain("send its text_version");
        const { text_version } = yield* Effect.flatMap(
          answer("query_error_tracking_issue", {
            project_id: 1,
            issueId: id,
          }),
          Schema.decodeUnknownEffect(
            Schema.Struct({ text_version: Schema.Finite }),
          ),
        );
        expect(
          yield* answer("error_tracking_issues_partial_update", {
            ...named,
            text_version,
          }),
        ).toMatchObject({ name: "Renamed" });
      }),
    );
  },
);
