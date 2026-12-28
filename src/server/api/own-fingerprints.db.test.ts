import { createHash } from "node:crypto";

import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { bucketReplayStore } from "../storage/replay-store.ts";
import { foldedApi } from "../testing/captured.ts";
import { onEachDatabase } from "../testing/databases.ts";
import { stored as storedRows } from "../testing/fold-records.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { addProject } from "../testing/projects.ts";

const KEY = "phx_test_key";
const TOKENS = { 1: "phc_a", 2: "phc_b" } as const;
const PERSON = "user-1";

const sha512 = (text: string) =>
  createHash("sha512").update(text).digest("hex");

const LONGEST = "a".repeat(64);
const LONGEST_ACCENTED = "é".repeat(32);

const STORED: readonly (readonly [sent: string, stored: string])[] = [
  ["checkout", "checkout"],
  ["Checkout", "Checkout"],
  ["  checkout ", "  checkout "],
  [LONGEST, LONGEST],
  [`${LONGEST}a`, sha512(`${LONGEST}a`)],
  [LONGEST_ACCENTED, LONGEST_ACCENTED],
  [`${LONGEST_ACCENTED}a`, sha512(`${LONGEST_ACCENTED}a`)],
  ["🦔".repeat(5000), sha512("🦔".repeat(5000))],
  ["a\0b", "a\uFFFDb"],
  [
    String.raw`cart/pay\now 'it' "is" 100%_`,
    String.raw`cart/pay\now 'it' "is" 100%_`,
  ],
];

const Rows = Schema.Struct({
  results: Schema.Array(Schema.Array(Schema.Unknown)),
});
const Events = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      properties: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
});
const IssuePage = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      aggregations: Schema.Struct({ occurrences: Schema.Finite }),
    }),
  ),
});
const People = Schema.Struct({
  results: Schema.Array(Schema.Struct({ uuid: Schema.String })),
});

const thrown = (value: string, own?: unknown) => ({
  event: "$exception",
  distinct_id: PERSON,
  properties: {
    $exception_list: [{ type: "Error", value }],
    ...(own === undefined ? {} : { $exception_fingerprint: own }),
  },
});

const quoted = (text: string) =>
  `'${text.replaceAll("\\", String.raw`\\`).replaceAll("'", String.raw`\'`)}'`;

const opened = Effect.gen(function* () {
  yield* addProject(TOKENS[1]);
  yield* addProject(TOKENS[2]);
  yield* addKey(KEY);
  const api = yield* foldedApi(bucketReplayStore(memoryBucket()));
  const call = (
    path: string,
    method: "DELETE" | "GET" | "PATCH" | "POST" = "GET",
    body?: unknown,
    project: 1 | 2 = 1,
  ) =>
    api.call(`/api/projects/${project}${path}`, {
      method,
      headers: { authorization: `Bearer ${KEY}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const send = (batch: readonly object[], project: 1 | 2 = 1) =>
    Effect.gen(function* () {
      const { status } = yield* api.call("/batch/", {
        method: "POST",
        body: JSON.stringify({ api_key: TOKENS[project], batch }),
      });
      expect(status).toBe(200);
      yield* api.fold;
    });
  const sql = (query: string) =>
    Effect.flatMap(
      call("/query/", "POST", { query: { kind: "HogQLQuery", query } }),
      ({ body }) =>
        Effect.map(
          Schema.decodeUnknownEffect(Rows)(body),
          ({ results }) => results,
        ),
    );
  const issues = (asked: object = {}, project: 1 | 2 = 1) =>
    Effect.flatMap(
      call(
        "/error_tracking/query/issues/",
        "POST",
        { status: "all", limit: 100, ...asked },
        project,
      ),
      ({ body }) =>
        Effect.map(
          Schema.decodeUnknownEffect(IssuePage)(body),
          ({ results }) => results,
        ),
    );
  const exceptions = Effect.flatMap(
    call("/events/?event=%24exception&limit=100"),
    ({ body }) =>
      Effect.map(Schema.decodeUnknownEffect(Events)(body), ({ results }) =>
        results.map(({ properties }) => properties),
      ),
  );
  return { call, send, sql, issues, exceptions };
});

const counted = [{ aggregations: { occurrences: 2 } }];

onEachDatabase("errors grouped by the app's own fingerprint", (it) => {
  it.effect("are found by the value the app sent", () =>
    Effect.gen(function* () {
      const { call, send, sql, issues, exceptions } = yield* opened;
      yield* send(
        STORED.flatMap(([sent], index) => [
          thrown(`first ${index}`, sent),
          thrown(`second ${index}`, sent),
        ]),
      );
      const stored = STORED.map(([, value]) => value).toSorted();

      const rows = yield* storedRows("select fingerprint from error_issues");
      expect(
        rows.map(({ fingerprint }) => String(fingerprint)).toSorted(),
      ).toEqual(stored);

      const groups = yield* sql(
        "select properties.$exception_fingerprint, count() from events group by 1",
      );
      expect(
        groups.toSorted((left, right) =>
          String(left[0]) < String(right[0]) ? -1 : 1,
        ),
      ).toEqual(stored.map((value) => [value, 2]));

      const events = yield* exceptions;
      expect(
        [
          ...new Set(
            events.map((event) => String(event["$exception_fingerprint"])),
          ),
        ].toSorted(),
      ).toEqual(stored);

      for (const value of stored) {
        expect(
          yield* sql(
            `select count() from events where properties.$exception_fingerprint = ${quoted(value)}`,
          ),
          value,
        ).toEqual([[2]]);
        const found = yield* issues({ fingerprint: value });
        expect(found, value).toMatchObject(counted);
        const { body } = yield* call("/error_tracking/query/issue/", "POST", {
          issueId: found[0]?.id,
        });
        expect(body, value).toMatchObject({
          id: found[0]?.id,
          impact: { occurrences: 2 },
        });
      }
      expect(yield* issues()).toHaveLength(STORED.length);
    }),
  );

  it.effect("are grouped by their stack when the value isn't text", () =>
    Effect.gen(function* () {
      const { send, issues, exceptions } = yield* opened;
      const unused = [null, 42, ["checkout"], { key: "checkout" }];
      yield* send([
        thrown("same"),
        ...unused.map((own) => thrown("same", own)),
        thrown("different", null),
      ]);
      const found = yield* issues({ orderBy: "occurrences" });
      expect(found.map(({ aggregations }) => aggregations.occurrences)).toEqual(
        [unused.length + 1, 1],
      );
      for (const event of yield* exceptions) {
        expect(event["$exception_fingerprint"]).toMatch(/^[\da-f]{64}$/u);
      }
    }),
  );

  it.effect("join the issue whose computed fingerprint the app sends", () =>
    Effect.gen(function* () {
      const { send, issues, exceptions } = yield* opened;
      yield* send([thrown("computed")]);
      const [event] = yield* exceptions;
      yield* send([thrown("other", event?.["$exception_fingerprint"])]);
      expect(yield* issues()).toMatchObject(counted);
    }),
  );

  it.effect("stay with their project, also when a person is deleted", () =>
    Effect.gen(function* () {
      const { call, send, issues } = yield* opened;
      const batch = [
        { event: "signup", distinct_id: PERSON, properties: {} },
        thrown("one", "checkout"),
        thrown("two", "checkout"),
      ];
      yield* send(batch, 1);
      yield* send(batch, 2);
      const asked = { fingerprint: "checkout" };
      const [mine] = yield* issues(asked, 1);
      const [theirs] = yield* issues(asked, 2);
      expect([mine, theirs]).toMatchObject([counted[0], counted[0]]);
      expect(mine?.id).not.toBe(theirs?.id);

      const { body } = yield* call(`/persons/?distinct_id=${PERSON}`);
      const { results } = yield* Schema.decodeUnknownEffect(People)(body);
      const { status } = yield* call(
        `/persons/${results[0]?.uuid}/?delete_events=true`,
        "DELETE",
      );
      expect(status).toBe(202);
      expect(yield* issues(asked, 1)).toEqual([]);
      expect(yield* issues(asked, 2)).toEqual([theirs]);
    }),
  );
});
