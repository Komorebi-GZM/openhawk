import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import type { EveryAppUser } from "@every-app/sdk/server";
import { Effect, Layer, Schema } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import { projectDeletes } from "../testing/projects.ts";
import { listed, signedIn } from "../testing/users.ts";

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const decodePage = Schema.decodeUnknownSync(
  Schema.Struct({ results: Schema.Array(Schema.Struct({ id: Schema.Int })) }),
);

const OWNER = signedIn("olive", "owner");
const MEMBER = signedIn("mo", "member");
const KEY = "phx_first_project";

const list = (
  user: EveryAppUser | null,
  init: {
    readonly method?: "HEAD";
    readonly headers?: Record<string, string>;
  } = {},
) =>
  app.call("/api/projects/", init, {
    database: adminLayer,
    user,
    members: [listed("olive", "owner"), listed("mo", "member")],
  });

const idsSeenBy = (user: EveryAppUser) =>
  Effect.map(list(user), ({ status, body }) => {
    expect(status).toBe(200);
    return decodePage(body).results.map(({ id }) => id);
  });

const stored = query<{ readonly count: number }>(
  "select count(*)::int as count from projects",
);

beforeEach(() =>
  query(
    "truncate api_keys, projects, retired_tokens restart identity cascade",
  ).pipe(Effect.provide(adminLayer)),
);

layer(Layer.merge(adminLayer, app.testApp), { excludeTestServices: true })(
  "GET /api/projects/ before there is a project",
  (it) => {
    it.effect(
      "creates the first one for an admin, however many tabs race",
      () =>
        Effect.gen(function* test() {
          const tab = idsSeenBy(OWNER);
          const answers = yield* Effect.all([tab, tab, tab], {
            concurrency: "unbounded",
          });
          const seen = yield* idsSeenBy(MEMBER);
          expect(seen).toHaveLength(1);
          expect(answers).toEqual([seen, seen, seen]);
          expect(yield* query("select name from dashboards")).toEqual([
            { name: "Dashboard" },
          ]);
        }),
    );

    it.effect("creates none for a member, an API key or a HEAD request", () =>
      Effect.gen(function* test() {
        yield* query(
          `insert into api_keys (owner_id, name, secret_hash, scopes) values ('olive', 'key', '${yield* hashedKey(KEY)}', ARRAY['*'])`,
        );
        expect(yield* idsSeenBy(MEMBER)).toEqual([]);
        const byKey = yield* list(null, {
          headers: { authorization: `Bearer ${KEY}` },
        });
        expect(byKey).toMatchObject({ status: 200, body: { count: 0 } });
        expect((yield* list(OWNER, { method: "HEAD" })).status).toBe(200);
        expect(yield* stored).toEqual([{ count: 0 }]);
      }),
    );

    it.effect("creates none in place of a deleted project", () =>
      Effect.gen(function* test() {
        const ids = yield* idsSeenBy(OWNER);
        expect(ids).toHaveLength(1);
        yield* query("update projects set deleting_at = now()");
        expect(yield* idsSeenBy(OWNER)).toEqual([]);
        yield* Effect.forEach(
          ids.flatMap((id) => projectDeletes(id)),
          (statement) => query(statement),
        );
        expect(yield* idsSeenBy(OWNER)).toEqual([]);
        expect(yield* stored).toEqual([{ count: 0 }]);
      }),
    );
  },
);
