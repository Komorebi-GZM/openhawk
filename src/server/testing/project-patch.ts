import { PgClient } from "@effect/sql-pg";
import { expect } from "@effect/vitest";
import { Effect, Predicate } from "effect";

import { adminLayer } from "./admin-database.ts";
import * as app from "./app.ts";
import { listed, signedIn } from "./users.ts";

export const resetOneProject = Effect.gen(function* reset() {
  const sql = yield* PgClient.PgClient;
  yield* sql.unsafe("truncate api_keys, projects restart identity cascade");
  yield* sql.unsafe(
    "insert into projects (token, name) values ('phc_one', 'one')",
  );
}).pipe(Effect.provide(adminLayer));

export const patchProject = (body: unknown) =>
  Effect.map(
    app.call(
      "/api/projects/1/",
      { method: "PATCH", body: JSON.stringify(body) },
      {
        database: adminLayer,
        user: signedIn("olive", "owner"),
        members: [listed("olive", "owner")],
      },
    ),
    ({ status, body: answer }) => ({ status, body: answer }),
  );

export const refused = (attr: string | null, code: string, detail: string) => ({
  status: 400,
  body: { type: "validation_error", code, detail, attr },
});

export const expectRefusals = (
  cases: readonly (readonly [object, ReturnType<typeof refused>])[],
) =>
  Effect.forEach(cases, ([body, expected]) =>
    Effect.map(patchProject(body), (answer) => {
      expect(answer, JSON.stringify(body)).toEqual(expected);
    }),
  );

export const storedConfig = (name: string, key: string) => (body: object) =>
  Effect.map(patchProject(body), (answer) => {
    const value = Predicate.isObject(answer.body)
      ? answer.body[name]
      : undefined;
    return [
      answer.status,
      Predicate.isObject(value) ? value[key] : undefined,
    ] as const;
  });
