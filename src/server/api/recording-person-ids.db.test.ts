import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { bucketReplayStore } from "../storage/replay-store.ts";
import { foldedApi } from "../testing/captured.ts";
import { dialectSql, onEachDatabase } from "../testing/databases.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { personId, seedPerson } from "../testing/persons.ts";
import { addProject } from "../testing/projects.ts";
import { seedRecording } from "../testing/recordings.ts";

const TOKEN = "phc_a";
const KEY = "phx_recording_person_ids";

const Page = Schema.Struct({
  results: Schema.Array(Schema.Struct({ id: Schema.String })),
  next_cursor: Schema.optionalKey(Schema.String),
});
const People = Schema.Struct({
  results: Schema.Array(Schema.Struct({ uuid: Schema.String })),
});

const minutesAgo = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();

const opened = Effect.gen(function* () {
  yield* addProject(TOKEN, { settings: { session_recording_opt_in: true } });
  yield* addKey(KEY);
  const api = yield* foldedApi(bucketReplayStore(memoryBucket()));
  const post = (path: string, body: unknown) =>
    Effect.gen(function* () {
      const { status } = yield* api.call(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(status).toBe(200);
    });
  const call = (path: string, method: "DELETE" | "GET" = "GET") =>
    api.call(`/api/projects/1/${path}`, {
      method,
      headers: { authorization: `Bearer ${KEY}` },
    });
  const page = (asked: Readonly<Record<string, unknown>>) =>
    Effect.gen(function* () {
      const { status, body } = yield* call(
        `session_recordings/?${new URLSearchParams(
          Object.entries(asked).map(([name, value]) => [
            name,
            typeof value === "string" ? value : JSON.stringify(value),
          ]),
        ).toString()}`,
      );
      expect(status, JSON.stringify(asked)).toBe(200);
      return yield* Schema.decodeUnknownEffect(Page)(body);
    });
  const found = (asked: Readonly<Record<string, unknown>>) =>
    Effect.map(page(asked), ({ results }) => results.map(({ id }) => id));
  return {
    call,
    page,
    found,
    byIds: (...ids: readonly string[]) => found({ distinct_ids: ids }),
    record: (session: string, distinctId: string) =>
      Effect.andThen(
        post("/s/", [
          {
            event: "$snapshot",
            properties: {
              token: TOKEN,
              distinct_id: distinctId,
              $session_id: session,
              $window_id: session,
              $snapshot_data: [
                {
                  type: 4,
                  data: { href: "https://a.test/" },
                  timestamp: Date.now() - 60_000,
                },
              ],
            },
          },
        ]),
        api.fold,
      ),
    send: (
      event: string,
      distinctId: string,
      properties: Readonly<Record<string, unknown>> = {},
    ) =>
      Effect.andThen(
        post("/batch/", {
          api_key: TOKEN,
          batch: [
            {
              event,
              distinct_id: distinctId,
              timestamp: minutesAgo(1),
              properties,
            },
          ],
        }),
        api.fold,
      ),
    remove: (distinctId: string, options = "") =>
      Effect.gen(function* () {
        const { body } = yield* call(`persons/?distinct_id=${distinctId}`);
        const { results } = yield* Schema.decodeUnknownEffect(People)(body);
        expect(results).toHaveLength(1);
        const { status } = yield* call(
          `persons/${results[0]?.uuid}/${options}`,
          "DELETE",
        );
        expect(status).toBe(202);
      }),
  };
});

const seeded = Effect.gen(function* () {
  const project = yield* opened;
  yield* seedPerson(101, {
    ids: ["anon-1", "user_42", "phone-1"],
    properties: { email: "ann@a.test" },
  });
  yield* seedPerson(102, { ids: ["anon-2", "user_43"] });
  for (const [index, [session, distinctId]] of [
    ["ann-new", "anon-1"] as const,
    ["ben", "anon-2"] as const,
    ["ann-old", "phone-1"] as const,
    ["nobody", "loner"] as const,
  ].entries()) {
    yield* seedRecording(session, {
      distinctId,
      start: minutesAgo(index + 1),
      blocks: [{ clicks: index }],
    });
  }
  return project;
});

const EVERY = ["ann-new", "ben", "ann-old", "nobody"];

const byId = (operator: string, value: unknown) => ({
  type: "person",
  key: "distinct_id",
  operator,
  value,
});

onEachDatabase("Recordings by a distinct ID", (it) => {
  it.effect("are found by the ID a visitor got after signing in", () =>
    Effect.gen(function* () {
      const { byIds, found, record, send } = yield* opened;
      yield* record("first", "anon");
      yield* record("other", "stranger");
      yield* send("$identify", "user_42", { $anon_distinct_id: "anon" });
      expect(yield* byIds("user_42")).toEqual(["first"]);
      expect(yield* byIds("anon")).toEqual(["first"]);
      expect(yield* found({ properties: [byId("exact", "user_42")] })).toEqual([
        "first",
      ]);
    }),
  );

  it.effect("are those of the ID's person, and of nobody else", () =>
    Effect.gen(function* () {
      const { byIds, found } = yield* seeded;
      yield* addProject("phc_b");
      yield* seedPerson(103, { project: 2, ids: ["user_42", "loner"] });
      yield* seedRecording("theirs", {
        project: 2,
        distinctId: "user_42",
        start: minutesAgo(1),
      });
      for (const [ids, sessions] of [
        [["user_42"], ["ann-new", "ann-old"]],
        [["user_43"], ["ben"]],
        [["ghost"], []],
        [["loner"], ["nobody"]],
        [["LONER"], []],
        [
          ["user_42", "anon-1"],
          ["ann-new", "ann-old"],
        ],
        [
          ["user_43", "loner", "ghost"],
          ["ben", "nobody"],
        ],
        [["user_42", "user_43", "loner"], EVERY],
        [
          [
            ...Array.from({ length: 300 }, (_none, at) => `no-${at}`),
            "user_43",
          ],
          ["ben"],
        ],
      ] as const) {
        expect(yield* byIds(...ids), ids.join()).toEqual(sessions);
      }
      const both = { distinct_ids: ["loner"], person_uuid: personId(101) };
      expect(yield* found(both)).toEqual(["ann-new", "ann-old", "nobody"]);
    }),
  );

  it.effect("keep their order and their pages", () =>
    Effect.gen(function* () {
      const { found, page } = yield* seeded;
      for (const asked of [
        { distinct_ids: ["user_42", "loner"] },
        { properties: [byId("exact", ["user_42", "loner"])] },
      ]) {
        const mine = ["ann-new", "ann-old", "nobody"];
        expect(yield* found(asked)).toEqual(mine);
        for (const order of [
          { order_direction: "ASC" },
          { order: "click_count" },
        ]) {
          expect(yield* found({ ...asked, ...order })).toEqual(
            mine.toReversed(),
          );
        }
        for (const order of ["start_time", "click_count"]) {
          const all = yield* found({ ...asked, order });
          let after = "";
          for (const session of all) {
            const { results, next_cursor: next } = yield* page({
              ...asked,
              order,
              limit: "1",
              ...(after === "" ? {} : { after }),
            });
            expect(results).toEqual([{ id: session }]);
            after = next ?? "";
          }
          expect(after).toBe("");
          expect(
            yield* found({ ...asked, order, limit: "1", offset: "1" }),
          ).toEqual([all[1]]);
        }
      }
    }),
  );

  it.effect("don't come back by the old ID of a deleted person", () =>
    Effect.gen(function* () {
      const { byIds, found, remove, send } = yield* seeded;
      yield* remove("user_42");
      expect(yield* byIds("user_42")).toEqual([]);
      expect(yield* found({ properties: [byId("exact", "user_42")] })).toEqual(
        [],
      );
      yield* send("$identify", "user_42", { $anon_distinct_id: "anon-9" });
      yield* seedRecording("again", {
        distinctId: "anon-9",
        start: minutesAgo(1),
      });
      expect(yield* byIds("user_42")).toEqual(["again"]);
      yield* remove("user_43", "?delete_recordings=true");
      expect(yield* byIds("user_43", "anon-2")).toEqual([]);
    }),
  );

  it.effect("follow an ID that a merge moved to another person", () =>
    Effect.gen(function* () {
      const { byIds, record, send } = yield* opened;
      yield* record("ann", "anon-1");
      yield* record("ben", "anon-2");
      yield* send("$identify", "user_42", { $anon_distinct_id: "anon-1" });
      yield* send("$identify", "user_43", { $anon_distinct_id: "anon-2" });
      expect(yield* byIds("user_43")).toEqual(["ben"]);
      yield* send("$merge_dangerously", "user_42", { alias: "user_43" });
      for (const id of ["user_42", "user_43", "anon-1", "anon-2"]) {
        expect((yield* byIds(id)).toSorted(), id).toEqual(["ann", "ben"]);
      }
    }),
  );

  it.effect("pass a property filter by any ID of their person", () =>
    Effect.gen(function* () {
      const { found } = yield* seeded;
      const ann = ["ann-new", "ann-old"];
      const others = ["ben", "nobody"];
      const nowhere = {
        type: "recording",
        key: "visited_page",
        operator: "icontains",
        value: "nowhere",
      };
      const cases: readonly (readonly [unknown, readonly string[]])[] = [
        [byId("exact", "user_42"), ann],
        [byId("exact", ["user_43", "loner"]), others],
        [byId("exact", "loner"), ["nobody"]],
        [byId("exact", "ghost"), []],
        [byId("icontains", "USER_42"), ann],
        [byId("regex", "^user_4[23]$"), ["ann-new", "ben", "ann-old"]],
        [byId("is_not", "user_42"), others],
        [byId("is_not", "loner"), ["ann-new", "ben", "ann-old"]],
        [byId("is_not", "ghost"), EVERY],
        [byId("not_icontains", "user_"), ["nobody"]],
        [byId("not_regex", "^user_42$"), others],
        [byId("is_set", "is_set"), EVERY],
        [byId("is_not_set", "is_not_set"), []],
      ];
      for (const [filter, sessions] of cases) {
        for (const asked of [
          { properties: [filter] },
          { properties: [filter, nowhere], operand: "OR" },
          { properties: [filter], order: "click_count" },
        ]) {
          expect(
            (yield* found(asked)).toSorted(),
            JSON.stringify(asked),
          ).toEqual(sessions.toSorted());
        }
      }
      expect(
        yield* found({
          properties: [byId("exact", "user_42"), byId("is_not", "phone-1")],
        }),
      ).toEqual([]);
    }),
  );

  it.effect("come in smaller pages when their persons are large", () =>
    Effect.gen(function* () {
      const { call, page } = yield* opened;
      yield* seedPerson(1, { ids: ["ann"] });
      yield* dialectSql({
        postgres:
          "update persons set properties = jsonb_build_object('bio', repeat('x', 500000))",
        d1: "update persons set properties = json_object('bio', hex(zeroblob(250000)))",
      });
      const sessions = Array.from(
        { length: 70 },
        (_unused, index) => `rec-${String(index).padStart(2, "0")}`,
      );
      for (const session of sessions) {
        yield* seedRecording(session, {
          distinctId: "ann",
          start: minutesAgo(5),
        });
      }
      const seen: string[] = [];
      const lengths: number[] = [];
      let after: string | undefined;
      do {
        const next = yield* page({
          limit: "1000",
          order_direction: "ASC",
          ...(after === undefined ? {} : { after }),
        });
        seen.push(...next.results.map(({ id }) => id));
        lengths.push(next.results.length);
        after = next.next_cursor;
      } while (after !== undefined);
      expect(seen).toEqual(sessions);
      expect(Math.max(...lengths) * 500_000).toBeLessThan(17 * 1024 * 1024);
      expect(lengths.length).toBeLessThan(4);
      const wide = yield* call("session_recordings/?limit=70&offset=0");
      expect(wide).toMatchObject({ status: 400, body: { attr: "limit" } });
      const small = yield* call("session_recordings/?limit=10&offset=60");
      expect(small).toMatchObject({ status: 200, body: { has_next: false } });
    }),
  );
});
