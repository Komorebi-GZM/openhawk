import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, Logger } from "effect";
import { FetchHttpClient } from "effect/http";

import { safeFailure } from "../../server/http/server-errors.ts";
import {
  balancedOr,
  meteredLakeJob,
  runLakeQuery,
  sqlString,
} from "./lake-sql.ts";
import type { LakeResources } from "./lake.ts";

const SQL_URL =
  "https://api.sql.cloudflarestorage.com/api/v1/accounts/acct/r2-sql/query/lake";

const fakeLake = (token = "lake-token"): LakeResources => ({
  bucket: {
    get: async () => Promise.resolve(null),
    head: async () => Promise.resolve(null),
  },
  catalog: {
    accountId: "acct",
    bucket: "lake",
    warehouse: "acct_lake",
    catalogUri: "https://catalog.cloudflarestorage.com/acct/lake",
    sqlUrl: SQL_URL,
  },
  token,
});

interface SqlCall {
  readonly url: string;
  readonly authorization: string | null;
  readonly body: unknown;
}

const fakeSql = (answer: () => Response) => {
  const calls: SqlCall[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    calls.push({
      url: request.url,
      authorization: request.headers.get("authorization"),
      body: await request.json(),
    });
    return answer();
  };
  return { calls, fetch };
};

const withFetch =
  (fetch: typeof globalThis.fetch) =>
  <Value, Failure, Needs>(effect: Effect.Effect<Value, Failure, Needs>) =>
    effect.pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );

describe("runLakeQuery", () => {
  it.effect("posts the warehouse and query with the lake's token", () =>
    Effect.gen(function* test() {
      const sql = fakeSql(() =>
        Response.json({
          success: true,
          result: {
            schema: [
              {
                name: "event",
                descriptor: { type: { name: "string" }, nullable: true },
              },
              {
                name: "count",
                descriptor: { type: { name: "int64" }, nullable: false },
              },
            ],
            rows: [{ event: "$pageview", count: 3 }],
          },
          errors: [],
        }),
      );
      const result = yield* runLakeQuery(fakeLake(), "SELECT 1").pipe(
        withFetch(sql.fetch),
      );
      expect(sql.calls).toEqual([
        {
          url: SQL_URL,
          authorization: "Bearer lake-token",
          body: { warehouse: "acct_lake", query: "SELECT 1" },
        },
      ]);
      expect(result.columns).toEqual(["event", "count"]);
      expect(result.types).toEqual(["string", "int64"]);
      expect(result.rows).toEqual([{ event: "$pageview", count: 3 }]);
    }),
  );

  it.effect(
    "names columns from the first row when R2 SQL sends no schema",
    () =>
      Effect.gen(function* test() {
        const sql = fakeSql(() =>
          Response.json({ success: true, result: { rows: [{ total: 1 }] } }),
        );
        const result = yield* runLakeQuery(fakeLake(), "SELECT 1").pipe(
          withFetch(sql.fetch),
        );
        expect(result.columns).toEqual(["total"]);
        expect(result.types).toEqual(["unknown"]);
      }),
  );

  it.effect("passes R2 SQL's message on, with its status and codes", () =>
    Effect.gen(function* test() {
      const sql = fakeSql(() =>
        Response.json(
          {
            success: false,
            errors: [{ code: 40_003, message: "column nope not found" }],
          },
          { status: 400 },
        ),
      );
      const exit = yield* runLakeQuery(fakeLake(), "SELECT nope").pipe(
        withFetch(sql.fetch),
        Effect.exit,
      );
      expect(exit).toEqual(
        Exit.fail(
          expect.objectContaining({
            status: 400,
            message: "column nope not found",
            codes: [40_003],
          }),
        ),
      );
    }),
  );

  it.effect("calls an unreadable answer a bad gateway", () =>
    Effect.gen(function* test() {
      const sql = fakeSql(() => new Response("<html>", { status: 200 }));
      const error = yield* runLakeQuery(fakeLake(), "SELECT 1").pipe(
        withFetch(sql.fetch),
        Effect.flip,
      );
      expect(error).toMatchObject({ _tag: "LakeQueryError", status: 502 });
      expect(error.message).toBe("R2 SQL answered 200 without JSON.");
    }),
  );

  it.effect("calls an unexpected shape a bad gateway", () =>
    Effect.gen(function* test() {
      const sql = fakeSql(() => Response.json({ rows: [] }));
      const error = yield* runLakeQuery(fakeLake(), "SELECT 1").pipe(
        withFetch(sql.fetch),
        Effect.flip,
      );
      expect(error).toMatchObject({ _tag: "LakeQueryError", status: 502 });
      expect(error.message).toBe("R2 SQL answered 200 in an unexpected shape.");
    }),
  );

  it.effect.each([
    [
      "unreachable",
      () =>
        Promise.reject(
          Object.assign(new TypeError("fetch failed"), { code: "ECONNRESET" }),
        ),
      { reason: "LakeQueryError.TypeError", error: "ECONNRESET" },
    ],
    [
      "interrupted",
      () =>
        Promise.resolve(
          new Response(
            new ReadableStream({
              pull: (body) => {
                body.error(new TypeError("terminated"));
              },
            }),
          ),
        ),
      {
        reason: "LakeQueryError.TypeError",
        error: "R2 SQL 502 interrupted",
      },
    ],
    [
      "not JSON",
      () => Promise.resolve(new Response("alice@example.com")),
      { reason: "LakeQueryError", error: "R2 SQL 502 not JSON" },
    ],
    [
      "in an unexpected shape",
      () => Promise.resolve(Response.json({ rows: ["alice@example.com"] })),
      { reason: "LakeQueryError", error: "R2 SQL 502 unexpected shape" },
    ],
  ] as const)(
    "says why without quoting the answer when R2 SQL is %s",
    ([, answer, logged]) =>
      Effect.gen(function* test() {
        const error = yield* runLakeQuery(fakeLake(), "SELECT 1").pipe(
          withFetch(answer),
          Effect.flip,
        );
        expect(safeFailure(error)).toEqual(logged);
        expect(Cause.pretty(Cause.fail(error))).not.toContain("alice");
      }),
  );

  it.effect("calls an unreachable R2 SQL a bad gateway", () =>
    Effect.gen(function* test() {
      const error = yield* runLakeQuery(fakeLake(), "SELECT 1").pipe(
        withFetch(async () => Promise.reject(new Error("offline"))),
        Effect.flip,
      );
      expect(error).toMatchObject({ _tag: "LakeQueryError", status: 502 });
      expect(error.message).toContain("couldn't be reached");
    }),
  );
});

const answered = (metrics: unknown) =>
  fakeSql(() =>
    Response.json({
      success: true,
      result: {
        rows: [{ count: 1 }],
        ...(metrics === null ? {} : { metrics }),
      },
    }),
  );

describe("lake scan metrics", () => {
  it.effect.each([
    [
      { files_scanned: 21, bytes_scanned: 102_257, rows: 3 },
      { filesScanned: 21, bytesScanned: 102_257 },
    ],
    [null, { filesScanned: undefined, bytesScanned: undefined }],
    [{ files_scanned: 59 }, { filesScanned: 59, bytesScanned: undefined }],
    [
      { files_scanned: "59", bytes_scanned: -1 },
      { filesScanned: undefined, bytesScanned: undefined },
    ],
    [
      { files_scanned: 1.5, bytes_scanned: 10 },
      { filesScanned: undefined, bytesScanned: 10 },
    ],
  ])("reads the scan %j alongside the rows", ([metrics, scan]) =>
    Effect.gen(function* test() {
      const result = yield* runLakeQuery(fakeLake(), "SELECT 1").pipe(
        withFetch(answered(metrics).fetch),
      );
      expect(result.rows).toEqual([{ count: 1 }]);
      expect(result.scan).toEqual(scan);
    }),
  );
  it.effect(
    "logs one line of numbers per job, without the query, the token or the response",
    () =>
      Effect.gen(function* test() {
        const lines: string[] = [];
        const capture = Logger.layer([
          Logger.map(Logger.formatJson, (line) => {
            lines.push(line);
          }),
        ]);
        let call = 0;
        const sql = fakeSql(() => {
          call += 1;
          return call === 3
            ? Response.json(
                {
                  success: false,
                  errors: [{ code: 1, message: "secret-body-text" }],
                },
                { status: 500 },
              )
            : Response.json({
                success: true,
                result: {
                  rows: [{ marker: "row-value-text" }],
                  metrics:
                    call === 1
                      ? { files_scanned: 21, bytes_scanned: 102_257 }
                      : { files_scanned: 38 },
                },
              });
        });
        const query = "SELECT 'distinct-id-in-the-query' AS marker";
        const lake = fakeLake("lake-token-value");
        yield* Effect.gen(function* job() {
          yield* runLakeQuery(lake, query);
          yield* runLakeQuery(lake, query);
          yield* Effect.exit(runLakeQuery(lake, query));
        }).pipe(
          meteredLakeJob("identity_verify"),
          withFetch(sql.fetch),
          Effect.provide(capture),
        );
        yield* Effect.succeed(1).pipe(
          meteredLakeJob("identity_verify"),
          Effect.provide(capture),
        );
        expect(lines).toHaveLength(1);
        const [line] = lines;
        for (const leak of [
          "distinct-id-in-the-query",
          "SELECT",
          "lake-token-value",
          "row-value-text",
          "secret-body-text",
          "acct_lake",
        ]) {
          expect(line).not.toContain(leak);
        }
        const parsed: unknown = JSON.parse(line ?? "{}");
        expect(parsed).toMatchObject({
          message: "lake_scan",
          annotations: {
            job: "identity_verify",
            outcome: "ok",
            queries: 3,
            files_scanned: 59,
            bytes_scanned: 102_257,
            scan_unknown: true,
          },
        });
      }),
  );
});

describe("balancedOr", () => {
  it("joins terms as a parenthesized tree split at the midpoint", () => {
    expect(balancedOr([])).toBe("FALSE");
    expect(balancedOr(["a"])).toBe("a");
    expect(balancedOr(["a", "b", "c"])).toBe("((a OR b) OR c)");
  });

  it("keeps every one of 2,000 terms", () => {
    const terms = Array.from(
      { length: 2000 },
      (_unused, index) => `(k = ${index})`,
    );
    expect(balancedOr(terms).match(/\(k = /gu)).toHaveLength(2000);
  });
});

it("uses the same literal encoding for server-built and editor queries", () => {
  expect(sqlString("O'Neil")).toBe("'O''Neil'");
  expect(sqlString(String.raw`a\b`)).toBe("concat('a', chr(92), 'b')");
  expect(sqlString("a\nb")).toBe("concat('a', chr(10), 'b')");
});
