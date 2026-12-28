import { fromApiToken } from "@distilled.cloud/cloudflare/Credentials";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { Effect, Redacted, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { vi } from "vitest";

import { migratedD1 } from "../../src/server/testing/databases.ts";
import { checkDatabase } from "./database.ts";

const STORAGE = {
  accountId: "account",
  databaseId: "own",
  catalogUri: "https://catalog.example.com/account/lake",
  warehouse: "account_lake",
  token: Redacted.make("token"),
  checkedAt: 0,
};

const Query = Schema.Struct({ sql: Schema.String });

type Lake = (path: string) => Response;

const holding =
  (table: string): Lake =>
  (path) =>
    Response.json(
      path.endsWith("/config")
        ? { defaults: {}, overrides: {} }
        : { metadata: { "format-version": 2, "table-uuid": table } },
    );

const failing =
  (status: number): Lake =>
  (path) =>
    path.endsWith("/config")
      ? Response.json({ defaults: {}, overrides: {} })
      : new Response(null, { status });

const database = Effect.gen(function* () {
  const db = yield* migratedD1;
  const query = (statement: string) => db.prepare(statement).all();
  const check = (lake: Lake) => {
    vi.stubGlobal(
      "fetch",
      async (input: Request | URL | string, init?: RequestInit) => {
        const request = new Request(input, init);
        const { hostname, pathname } = new URL(request.url);
        if (hostname === "catalog.example.com") {
          return lake(pathname);
        }
        const { sql } = await Schema.decodeUnknownPromise(Query)(
          await request.json(),
        );
        const { results } = await query(sql);
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: [{ success: true, results }],
        });
      },
    );
    return checkDatabase(STORAGE).pipe(
      Effect.provide([
        FetchHttpClient.layer,
        fromApiToken({ apiToken: Redacted.make("token") }),
      ]),
    );
  };
  const refusal = (lake: Lake) => Effect.map(Effect.flip(check(lake)), String);
  return {
    check,
    refusal,
    run: (statement: string) => Effect.promise(() => query(statement)),
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the database of an install", () => {
  it.live("goes with any lake before the first events", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { check, run } = yield* database;
        yield* run(
          "insert into projects (token, name) values ('phc_first', 'first')",
        );
        yield* run("insert into basin_cursor (id, state) values (-1, '1')");
        yield* check(failing(404));
      }),
    ),
  );

  it.live("only goes with the lake its events came from", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { check, refusal, run } = yield* database;
        yield* run(
          `insert into basin_cursor (id, state) values (1, '{"table":"ours","parent":"1","child":null,"offset":0}')`,
        );
        yield* check(holding("ours"));
        expect(yield* refusal(holding("new"))).toContain("a lake that is gone");
        expect(yield* refusal(failing(404))).toContain("a lake that is gone");
        for (const status of [401, 403, 429, 500]) {
          expect(yield* refusal(failing(status)), String(status)).toContain(
            "Couldn't read the lake",
          );
        }
      }),
    ),
  );
});
