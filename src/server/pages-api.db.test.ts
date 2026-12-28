import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { Atom, AtomRegistry } from "effect/reactivity";

import { runtime } from "../client/api/atoms.ts";
import { dashboardListAtom } from "../client/api/dashboards.ts";
import { statusOf } from "../client/api/request.ts";
import { pagesApi } from "./pages-api.ts";
import { adminLayer } from "./testing/admin-database.ts";
import type { TestApp } from "./testing/app.ts";
import { serve, testApp } from "./testing/app.ts";
import { hashedKey } from "./testing/keys.ts";
import { listed, signedIn } from "./testing/users.ts";

const KEY = "phx_pages_forged";

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const forgedPage = new Request(
  `https://openhawk.test/project/1?personal_api_key=${KEY}`,
  {
    headers: {
      authorization: `Bearer ${KEY}`,
      "x-everyapp-identity": "forged.identity.token",
    },
  },
);

const dashboardsServed = (user: ReturnType<typeof signedIn> | null) =>
  Effect.gen(function* render() {
    const context = yield* Effect.context<TestApp>();
    const registry = AtomRegistry.make({
      initialValues: [
        Atom.initialValue(
          runtime.layer,
          pagesApi(forgedPage, async (call) =>
            Effect.runPromiseWith(context)(
              serve(call, {
                database: adminLayer,
                user,
                members: [listed("olive"), listed("fixture-owner")],
              }),
            ),
          ),
        ),
      ],
    });
    const served = yield* AtomRegistry.getResult(
      registry,
      dashboardListAtom(1),
    ).pipe(
      Effect.match({
        onFailure: statusOf,
        onSuccess: () => 200,
      }),
    );
    registry.dispose();
    return served;
  });

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* query("truncate api_keys, projects restart identity cascade");
    yield* query(
      "insert into projects (token, name, settings) values ('phc_pages', 'Shop', '{}')",
    );
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'key', '${yield* hashedKey(KEY)}')`,
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "pages rendered on the server",
  (it) => {
    it.effect("read a project as the signed-in person", () =>
      Effect.gen(function* test() {
        expect(yield* dashboardsServed(signedIn("olive"))).toBe(200);
      }),
    );

    it.effect(
      "read nothing for a page request whose identity was not verified, whatever credentials it carries",
      () =>
        Effect.gen(function* test() {
          expect(yield* dashboardsServed(null)).toBe(401);
        }),
    );
  },
);
