import { expect } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import type { IssueMatch } from "../../issues/issues.ts";
import { Issues } from "../../issues/issues.ts";
import { EventQuery, QueryResultTooLarge } from "../storage/event-query.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import { foldedApi } from "../testing/captured.ts";
import {
  onEachDatabase,
  portableSql,
  TestDatabase,
} from "../testing/databases.ts";
import { dataFusionForSqlite } from "../testing/datafusion-sqlite.ts";
import { archiveQuery, issueArchive } from "../testing/issue-archive.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { sentRows } from "../testing/projected-stream.ts";
import { addProject } from "../testing/projects.ts";
import { hawkqlSyntax } from "../testing/sql-archive.ts";
import { ALL_ISSUES, IN_UTC, send } from "../testing/visibility.ts";
import { truncatedText } from "./issue-event-fields.ts";
import { searchIssues } from "./issue-search.ts";

const TOKEN = "phc_a";
const KEY = "phx_test_key";

const Texts = Schema.Struct({
  id: Schema.String,
  name: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
});
const List = Schema.Struct({ results: Schema.Array(Texts) });

const long = (start: string) => `${start} ${"🦔 é ".repeat(5000)}end`;

const SENT = ["one", "two", "three"].map((start) => ({
  name: long(`${start} type`),
  description: long(`${start} message`),
}));

const shown = (text: string) => truncatedText(text, 300);

const LISTED = SENT.map(({ name, description }) => ({
  name: shown(name),
  description: shown(description),
}));

const texts = ({ name, description }: typeof Texts.Type) => ({
  name,
  description,
});

const beforeReadingTexts =
  (first: (match: IssueMatch) => Effect.Effect<unknown, never, TestDatabase>) =>
  <Value, Failure, Needs>(asked: Effect.Effect<Value, Failure, Needs>) =>
    Effect.gen(function* () {
      const database = yield* TestDatabase;
      const layer = Layer.effect(
        Issues,
        Effect.map(Issues, (issues) =>
          Issues.of({
            ...issues,
            matching: (match) =>
              first(match).pipe(
                Effect.provideService(TestDatabase, database),
                Effect.andThen(issues.matching(match)),
              ),
          }),
        ),
      ).pipe(Layer.provideMerge(database.layer));
      return yield* Effect.provideService(asked, TestDatabase, {
        ...database,
        layer,
      });
    });

interface Crash {
  readonly name: string;
  readonly description: string;
  readonly fingerprint: string;
  readonly minutesAgo: number;
}

const seeding = Effect.fnUntraced(function* (crashes: readonly Crash[]) {
  yield* addProject(TOKEN);
  yield* addKey(KEY);
  const api = yield* foldedApi(bucketReplayStore(memoryBucket()));
  yield* api.call("/batch/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      api_key: TOKEN,
      batch: crashes.map(({ name, description, fingerprint, minutesAgo }) => ({
        event: "$exception",
        distinct_id: "user-1",
        timestamp: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
        properties: {
          $exception_list: [{ type: name, value: description }],
          $exception_fingerprint: fingerprint,
        },
      })),
    }),
  });
  yield* api.fold;
  yield* portableSql("update error_issues set created_at = last_seen");
  const call = (path: string, method: "GET" | "PATCH" | "POST", body = {}) =>
    Effect.map(
      api.call(`/api/projects/1/error_tracking${path}`, {
        method,
        headers: {
          authorization: `Bearer ${KEY}`,
          "content-type": "application/json",
        },
        ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
      }),
      (answer) => answer.body,
    );
  const find = (asked: Readonly<Record<string, string | number>>) =>
    Effect.flatMap(call("/query/issues/", "POST", asked), (body) =>
      Schema.decodeUnknownEffect(List)(body),
    );
  const one = (id: string, method: "GET" | "PATCH", body = {}) =>
    Effect.flatMap(call(`/issues/${id}/`, method, body), (answer) =>
      Schema.decodeUnknownEffect(Texts)(answer),
    );
  return { call, find, one };
});

const seeded = seeding(
  SENT.map((text, at) => ({
    ...text,
    fingerprint: `issue ${at}`,
    minutesAgo: at + 1,
  })),
);

const forgetTitles = portableSql(
  "update error_issues set name = null, description = null",
);

const readingAtMost = (bytes: number) => {
  const archive = archiveQuery(
    issueArchive(sentRows, (sql) => dataFusionForSqlite(hawkqlSyntax(sql))),
  );
  const answers: string[] = [];
  const query = EventQuery.of({
    ...archive,
    run: (sql, limit) =>
      Effect.flatMap(archive.run(sql, limit), (answer) => {
        const fits = JSON.stringify(answer.rows).length <= bytes;
        if (sql.includes("AS properties")) {
          answers.push(`${answer.rows.length} ${fits ? "read" : "refused"}`);
        }
        return fits
          ? Effect.succeed(answer)
          : Effect.fail(new QueryResultTooLarge({ limit: bytes }));
      }),
  });
  return { answers, query };
};

const DAY = 24 * 60;

onEachDatabase("An issue with a long name and description", (it) => {
  it.effect("is short in every list, and whole on its own", () =>
    Effect.gen(function* () {
      const { call, find, one } = yield* seeded;
      expect(LISTED[0]?.description).toMatch(/^[^]{300}$/u);
      for (const forget of [
        "select 1",
        "update error_issues set name = null, description = null",
      ]) {
        yield* portableSql(forget);
        for (const asked of [
          { orderBy: "last_seen" },
          { orderBy: "first_seen", orderDirection: "DESC" },
          { orderBy: "last_seen", searchQuery: "message" },
        ]) {
          const { results } = yield* find(asked);
          expect(results.map((issue) => texts(issue))).toEqual(LISTED);
        }
        const all = yield* Schema.decodeUnknownEffect(List)(
          yield* call("/issues/", "GET"),
        );
        expect(all.results.map((issue) => texts(issue))).toEqual(LISTED);
        const id = all.results[0]?.id ?? "";
        expect(texts(yield* one(id, "GET"))).toEqual(SENT[0]);
        yield* one(id, "PATCH", LISTED[0]);
        expect(
          yield* portableSql(
            "select id from error_issues where name_edited or description_edited",
          ),
        ).toEqual([]);
        expect(texts(yield* one(id, "GET"))).toEqual(SENT[0]);
      }
    }),
  );

  it.effect("is found by the start of its new name", () =>
    Effect.gen(function* () {
      const { find, one } = yield* seeded;
      const { results } = yield* find({ orderBy: "last_seen" });
      const id = results[1]?.id ?? "";
      yield* one(id, "PATCH", { name: `Überschrift ${"x".repeat(5000)}` });
      for (const [searchQuery, ids] of [
        ["überschrift", [id]],
        ["truncated", []],
      ] as const) {
        const found = yield* find({ orderBy: "last_seen", searchQuery });
        expect(found.results.map((issue) => issue.id)).toEqual(ids);
      }
    }),
  );

  it.effect("is read with its texts only for the page that shows it", () =>
    Effect.gen(function* () {
      const read: (readonly string[])[] = [];
      const { results } = yield* Effect.gen(function* () {
        const { find } = yield* seeded;
        return yield* find({ orderBy: "first_seen", limit: 1, offset: 1 });
      }).pipe(
        beforeReadingTexts(({ fingerprints }) =>
          Effect.sync(() => read.push(fingerprints)),
        ),
      );
      expect(results.map((issue) => texts(issue))).toEqual([LISTED[1]]);
      expect(read.map((fingerprints) => fingerprints.length)).toEqual([1]);
    }),
  );

  it.effect("stays on its page when it is resolved during the read", () =>
    Effect.gen(function* () {
      const { results } = yield* Effect.gen(function* () {
        const { find } = yield* seeded;
        return yield* find({ orderBy: "first_seen", limit: 1 });
      }).pipe(
        beforeReadingTexts(() =>
          portableSql("update error_issues set status = 'resolved'"),
        ),
      );
      expect(results.map((issue) => texts(issue))).toEqual([LISTED[0]]);
    }),
  );

  it.effect("is listed when its events don't fit into one read", () =>
    Effect.gen(function* () {
      yield* seeded;
      yield* forgetTitles;
      const { answers, query } = readingAtMost(150_000);
      for (const asking of [
        send("/error_tracking/issues/"),
        send("/error_tracking/query/issues/", {
          method: "POST",
          body: ALL_ISSUES,
        }),
      ]) {
        const { body } = yield* Effect.provideService(
          asking,
          EventQuery,
          query,
        );
        const { results } = yield* Schema.decodeUnknownEffect(List)(body);
        expect(results.map((issue) => texts(issue))).toEqual(LISTED);
        expect(answers.splice(0)).toEqual([
          "3 refused",
          "2 refused",
          "1 read",
          "1 read",
          "1 read",
        ]);
      }
    }),
  );

  it.effect("is refused when one event alone doesn't fit into a read", () =>
    Effect.gen(function* () {
      yield* seeded;
      yield* forgetTitles;
      const { answers, query } = readingAtMost(50_000);
      expect(
        yield* Effect.flip(
          searchIssues(IN_UTC, { orderBy: "first_seen" }).pipe(
            Effect.provideService(EventQuery, query),
          ),
        ),
      ).toMatchObject({ status: 422, code: "result_too_large" });
      expect(answers).toEqual(["3 refused", "2 refused", "1 refused"]);
    }),
  );

  it.effect("has the same title when its list is read in parts", () =>
    Effect.gen(function* () {
      yield* seeding(
        [
          ["both", "older", 20],
          ["both", "newer", 1],
          ["old", "oldest", 21],
        ].map(([fingerprint, start, days]) => ({
          name: long(`${start} type`),
          description: long(`${start} message`),
          fingerprint: String(fingerprint),
          minutesAgo: Number(days) * DAY,
        })),
      );
      yield* forgetTitles;
      const { answers, query } = readingAtMost(150_000);
      const { body } = yield* Effect.provideService(
        send("/error_tracking/issues/"),
        EventQuery,
        query,
      );
      const { results } = yield* Schema.decodeUnknownEffect(List)(body);
      expect(results.map((issue) => texts(issue))).toEqual(
        ["older", "oldest"].map((start) => ({
          name: shown(long(`${start} type`)),
          description: shown(long(`${start} message`)),
        })),
      );
      expect(answers).toEqual(["2 refused", "1 read", "1 read"]);
    }),
  );

  it.effect("keeps its text when a very long event's is sent back", () =>
    Effect.gen(function* () {
      const first = { name: "type first", description: "message first" };
      const second = {
        name: `type ${"x".repeat(100_000)}`,
        description: `message ${"x".repeat(300_000)}`,
      };
      const { call, one } = yield* seeding([
        { ...first, fingerprint: "one", minutesAgo: 2 },
        { ...second, fingerprint: "one", minutesAgo: 1 },
      ]);
      yield* forgetTitles;
      const { results } = yield* Schema.decodeUnknownEffect(List)(
        yield* call("/issues/", "GET"),
      );
      const id = results[0]?.id ?? "";
      yield* one(id, "PATCH", {
        name: shown(second.name),
        description: shown(second.description),
      });
      expect(texts(yield* one(id, "GET"))).toEqual(first);
    }),
  );

  it.effect("keeps its text when one of many like it is sent back", () =>
    Effect.gen(function* () {
      const messages = Array.from(
        { length: 101 },
        (_message, at) => `${"x".repeat(400)} ${1000 + at}`,
      );
      const { call, one } = yield* seeding(
        messages.map((description, at) => ({
          name: "type",
          description,
          fingerprint: "one",
          minutesAgo: 200 - at,
        })),
      );
      yield* forgetTitles;
      const { results } = yield* Schema.decodeUnknownEffect(List)(
        yield* call("/issues/", "GET"),
      );
      const id = results[0]?.id ?? "";
      yield* one(id, "PATCH", { description: messages.at(-1) });
      expect(texts(yield* one(id, "GET")).description).toBe(messages[0]);
    }),
  );

  it.effect("is edited however much text its events hold", () =>
    Effect.gen(function* () {
      const { call, one } = yield* seeding(
        Array.from({ length: 20 }, (_crash, at) => ({
          name: "type",
          description: long(`Error ${at}`),
          fingerprint: "one",
          minutesAgo: 20 - at,
        })),
      );
      yield* forgetTitles;
      const { results } = yield* Schema.decodeUnknownEffect(List)(
        yield* call("/issues/", "GET"),
      );
      const id = results[0]?.id ?? "";
      const { status } = yield* send(`/error_tracking/issues/${id}/`, {
        method: "PATCH",
        body: { description: "Error" },
      }).pipe(Effect.provideService(EventQuery, readingAtMost(150_000).query));
      expect(status).toBe(200);
      expect(texts(yield* one(id, "GET")).description).toBe("Error");
    }),
  );
});
