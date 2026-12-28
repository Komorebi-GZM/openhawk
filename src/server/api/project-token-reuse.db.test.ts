import { PgClient } from "@effect/sql-pg";
import { describe, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { postgresDatabase } from "../../db/database.ts";
import { sqlStateOf } from "../../db/pg.ts";
import { purgeDeletedProjects } from "../storage/project-purge.ts";
import { ReplayStore, bucketReplayStore } from "../storage/replay-store.ts";
import { SymbolStore, bucketSymbolStore } from "../storage/symbol-store.ts";
import { adminLayer } from "../testing/admin-database.ts";
import type { Sent } from "../testing/app.ts";
import * as app from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { ORG_ID, listed } from "../testing/users.ts";

const exec = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(text));
const rows = (text: string, params: readonly unknown[] = []) =>
  Effect.flatMap(PgClient.PgClient, (sql) =>
    sql.unsafe<Record<string, unknown>>(text, params),
  );
const refusal = (text: string) =>
  Effect.map(Effect.flip(exec(text)), (error) => ({
    code: sqlStateOf(error),
  }));

const reset = Effect.gen(function* reset() {
  yield* exec(
    "truncate api_keys, projects, retired_tokens, basin_retention restart identity cascade",
  );
  yield* exec(
    "insert into projects (token, name) values ('phc_one', 'one'), ('phc_two', 'two')",
  );
  yield* rows(
    "insert into api_keys (name, secret_hash, owner_id, org_id) values ('k', $1, 'olive', $2)",
    [yield* hashedKey("phx_owner"), ORG_ID],
  );
});
const settle = Effect.gen(function* settle() {
  yield* exec("rollback");
  yield* exec("reset role");
  yield* exec("truncate basin_retention");
}).pipe(Effect.orDie);
const fresh = Effect.acquireRelease(reset, () => settle);

const bucket = memoryBucket();
const database = Effect.map(PgClient.PgClient, (sql) =>
  postgresDatabase(Layer.succeed(PgClient.PgClient, sql)),
);
const send = (path: string, sent: Sent) =>
  Effect.flatMap(database, (pg) =>
    Effect.map(
      app.call(path, sent, {
        database: pg,
        replays: bucketReplayStore(bucket),
        members: [listed("olive", "owner")],
      }),
      ({ status, body }) => ({ status, body }),
    ),
  );
const patch = (project: number, token: string) =>
  send(`/api/projects/${project}/`, {
    method: "PATCH",
    headers: { authorization: "Bearer phx_owner" },
    body: JSON.stringify({ api_token: token }),
  });
const tokens = rows("select id::int as id, token from projects order by id");
const refused = {
  status: 400,
  body: {
    type: "validation_error",
    code: "unique",
    detail: "Another project already uses this token.",
    attr: "api_token",
  },
};
const unique = { code: "23505" };
const CLAIM_ONE = "update projects set token = 'phc_one' where id = 2";

describe("token reuse", () => {
  layer(Layer.mergeAll(adminLayer, app.testApp), {
    excludeTestServices: true,
  })((suite) => {
    suite.layer(Layer.effectDiscard(fresh), { buildPerTest: true })((it) => {
      it.effect("keeps a token another project released, permanently", () =>
        Effect.gen(function* test() {
          expect((yield* patch(1, "phc_moved")).status).toBe(200);
          expect(yield* patch(2, "phc_one")).toEqual(refused);
          expect(yield* tokens).toEqual([
            { id: 1, token: "phc_moved" },
            { id: 2, token: "phc_two" },
          ]);
          expect(yield* refusal(CLAIM_ONE)).toMatchObject(unique);
        }),
      );

      it.effect(
        "keeps every reservation when other tokens are released later",
        () =>
          Effect.gen(function* test() {
            expect((yield* patch(1, "phc_moved")).status).toBe(200);
            expect((yield* patch(2, "phc_elsewhere")).status).toBe(200);
            expect(
              yield* rows(
                "select released_by::int as project from retired_tokens order by 1",
              ),
            ).toEqual([{ project: 1 }, { project: 2 }]);
            expect(yield* patch(2, "phc_one")).toEqual(refused);
          }),
      );

      it.effect("the trigger refuses a claim that skips the API check", () =>
        Effect.gen(function* test() {
          yield* exec("update projects set token = 'phc_moved' where id = 1");
          expect(yield* refusal(CLAIM_ONE)).toMatchObject(unique);
          expect(yield* tokens).toEqual([
            { id: 1, token: "phc_moved" },
            { id: 2, token: "phc_two" },
          ]);
          expect((yield* patch(2, "phc_one")).status).toBe(400);
        }),
      );

      it.effect("leaves no function a restricted role can run", () =>
        Effect.gen(function* test() {
          expect(
            yield* rows(
              `select p.oid::regprocedure::text as name from pg_proc p
       where p.pronamespace = 'public'::regnamespace
         and has_function_privilege('public', p.oid, 'EXECUTE')
       order by 1`,
            ),
          ).toEqual([]);
          yield* exec("drop role if exists token_reuse_bare");
          yield* exec("create role token_reuse_bare nologin noinherit");
          yield* Effect.gen(function* audit() {
            yield* exec("grant usage on schema public to token_reuse_bare");
            expect(
              yield* rows(
                `select format('%s can run %s', t.rolname, p.oid::regprocedure) as problem
         from pg_roles t, pg_proc p
         join pg_namespace n on n.oid = p.pronamespace
         where t.rolname = 'token_reuse_bare'
           and n.nspname not in ('pg_catalog', 'information_schema')
           and has_schema_privilege(t.oid, n.oid, 'USAGE')
           and has_function_privilege(t.oid, p.oid, 'EXECUTE')`,
              ),
            ).toEqual([]);
          }).pipe(
            Effect.ensuring(
              Effect.andThen(
                exec("revoke usage on schema public from token_reuse_bare"),
                exec("drop role token_reuse_bare"),
              ).pipe(Effect.orDie),
            ),
          );
        }),
      );

      it.effect("holds a token for a writer that owns no function", () =>
        Effect.gen(function* test() {
          yield* exec("drop role if exists token_reuse_writer");
          yield* exec("create role token_reuse_writer nologin");
          yield* Effect.gen(function* write() {
            yield* exec(
              "grant pg_read_all_data, pg_write_all_data to token_reuse_writer",
            );
            yield* exec("set role token_reuse_writer");
            yield* exec("update projects set token = 'phc_moved' where id = 1");
            expect(yield* refusal(CLAIM_ONE)).toMatchObject(unique);
            yield* exec("delete from projects where id = 2");
            yield* exec("reset role");
            expect(yield* tokens).toEqual([{ id: 1, token: "phc_moved" }]);
            expect(
              yield* rows(
                "select released_by::int as project from retired_tokens order by 1",
              ),
            ).toEqual([{ project: 1 }, { project: 2 }]);
          }).pipe(
            Effect.ensuring(
              Effect.gen(function* revoke() {
                yield* exec("reset role");
                yield* exec(
                  "revoke pg_read_all_data, pg_write_all_data from token_reuse_writer",
                );
                yield* exec("drop role token_reuse_writer");
              }).pipe(Effect.orDie),
            ),
          );
        }),
      );

      it.effect("lets the releasing project take its own token back", () =>
        Effect.gen(function* test() {
          expect((yield* patch(1, "phc_moved")).status).toBe(200);
          expect((yield* patch(1, "phc_one")).status).toBe(200);
          expect(yield* patch(2, "phc_moved")).toEqual(refused);
          expect((yield* patch(2, "phc_three")).status).toBe(200);
          expect(yield* patch(1, "phc_two")).toEqual(refused);
        }),
      );

      it.effect("records digests only, with the releasing project", () =>
        Effect.gen(function* test() {
          yield* exec("update projects set token = 'phc_moved' where id = 1");
          yield* exec(
            "update projects set token = token, name = 'x' where id = 2",
          );
          const recorded = yield* rows(
            "select token_digest, released_by::int as project from retired_tokens",
          );
          const digest = (yield* rows(
            "select encode(sha256(convert_to('phc_one', 'UTF8')), 'hex') as d",
          ))[0]?.["d"];
          expect(recorded).toEqual([{ token_digest: digest, project: 1 }]);
          expect(JSON.stringify(recorded)).not.toContain("phc_");
        }),
      );

      it.effect("checks a claim again at commit", () =>
        Effect.gen(function* test() {
          yield* exec("update projects set token = 'phc_moved' where id = 1");
          yield* exec("update retired_tokens set released_by = 2");
          yield* exec("begin");
          yield* exec("update projects set token = 'phc_one' where id = 2");
          yield* exec(
            "update retired_tokens set released_by = 1 where released_by = 2 and token_digest = encode(sha256(convert_to('phc_one', 'UTF8')), 'hex')",
          );
          expect(yield* refusal("commit")).toMatchObject(unique);
          expect(yield* tokens).toEqual([
            { id: 1, token: "phc_moved" },
            { id: 2, token: "phc_two" },
          ]);
        }),
      );

      it.effect("holds the token of a deleted project through its purge", () =>
        Effect.gen(function* test() {
          expect(
            (yield* send("/api/projects/1/", {
              method: "DELETE",
              headers: { authorization: "Bearer phx_owner" },
            })).status,
          ).toBe(204);
          expect(yield* patch(2, "phc_one")).toEqual(refused);
          yield* exec(
            "update projects set deleting_at = deleting_at - interval '1 hour' where id = 1",
          );
          const pg = yield* database;
          const summary = yield* purgeDeletedProjects().pipe(
            Effect.provide(
              Layer.mergeAll(
                pg,
                Layer.succeed(ReplayStore, bucketReplayStore(bucket)),
                Layer.succeed(SymbolStore, bucketSymbolStore(memoryBucket())),
              ),
            ),
          );
          expect(summary.projects).toBe(1);
          expect(yield* tokens).toEqual([{ id: 2, token: "phc_two" }]);
          expect(yield* patch(2, "phc_one")).toEqual(refused);
          expect(yield* refusal(CLAIM_ONE)).toMatchObject(unique);
          expect(yield* patch(2, "phc_one")).toEqual(refused);
          expect(yield* refusal(CLAIM_ONE)).toMatchObject(unique);
          expect(yield* tokens).toEqual([{ id: 2, token: "phc_two" }]);
        }),
      );
    });
  });
});
