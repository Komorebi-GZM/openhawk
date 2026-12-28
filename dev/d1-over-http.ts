import { Schema } from "effect";

import type { D1Binding } from "../src/db/d1.ts";
import { D1_PATH } from "./d1-binding.ts";

const D1Call = Schema.Struct({
  as: Schema.Literals(["raw", "results"]),
  statements: Schema.Array(
    Schema.Struct({
      query: Schema.String,
      params: Schema.Array(Schema.Unknown),
    }),
  ),
});
type D1Call = typeof D1Call.Type;

const Answer = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ answers: Schema.Array(Schema.Unknown) }),
    Schema.Struct({ error: Schema.String }),
  ]),
);

export const d1OverHttp = (origin: string): D1Binding => {
  const send = async (call: D1Call) => {
    const response = await fetch(new URL(D1_PATH, origin), {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify(call),
    });
    const answer = Schema.decodeUnknownSync(Answer)(await response.text());
    if ("error" in answer) {
      throw new Error(answer.error);
    }
    return answer.answers;
  };
  const one = async (
    as: D1Call["as"],
    statement: D1Call["statements"][number],
  ) => (await send({ as, statements: [statement] }))[0];
  const prepare = (query: string, params: readonly unknown[] = []) => ({
    query,
    params,
    bind: (...bound: readonly unknown[]) => prepare(query, bound),
    all: () => one("results", { query, params }),
    raw: () => one("raw", { query, params }),
  });
  const binding = {
    prepare: (query: string) => prepare(query),
    batch: (statements: D1Call["statements"]) =>
      send({
        as: "results",
        statements: statements.map(({ query, params }) => ({ query, params })),
      }),
  };
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion
  return binding as unknown as D1Binding;
};

const run = async (request: Request, database: D1Database) => {
  const { as, statements } = Schema.decodeUnknownSync(D1Call)(
    await request.json(),
  );
  const bound = statements.map(({ query, params }) =>
    database.prepare(query).bind(...params),
  );
  try {
    return Response.json({
      answers:
        as === "raw"
          ? await Promise.all(bound.map(async (each) => each.raw()))
          : await database.batch(bound),
    });
  } catch (error) {
    return Response.json({
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

export const answeringD1 = (
  worker: ExportedHandler<Env>,
): ExportedHandler<Env & { readonly DB: D1Database }> => ({
  ...worker,
  fetch: (request, env, ctx) => {
    const { origin, pathname } = new URL(request.url);
    if (pathname === D1_PATH) {
      return request.method === "POST" &&
        request.headers.get("origin") === origin
        ? run(request, env.DB)
        : new Response(null, { status: 403 });
    }
    if (worker.fetch === undefined) {
      throw new Error("The Worker has no fetch handler.");
    }
    return worker.fetch(request, env, ctx);
  },
});
