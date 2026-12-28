import { Cause, Effect } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { append, dropProject, projectRows, queryLake } from "./local-lake.ts";

let catalogReads = 0;

type Answering = Effect.Effect<
  Response,
  unknown,
  Effect.Services<ReturnType<typeof append>>
>;

const answer = (method: string, url: URL, body: string): Answering => {
  const id = Number(url.searchParams.get("project"));
  if (method === "GET" && url.pathname === "/rows") {
    return Effect.succeed(Response.json(projectRows(id)));
  }
  if (method === "GET" && url.pathname === "/catalog-reads") {
    return Effect.succeed(Response.json(catalogReads));
  }
  if (method === "GET" && url.pathname === "/") {
    return Effect.succeed(new Response("ok"));
  }
  if (method === "POST" && url.pathname === "/query") {
    return queryLake(body);
  }
  if (method === "POST" && url.pathname === "/append") {
    return Effect.as(append(body), Response.json({ appended: true }));
  }
  if (method === "POST" && url.pathname === "/drop-project") {
    dropProject(id);
    return Effect.succeed(Response.json({ dropped: true }));
  }
  if (url.pathname.startsWith("/catalog/")) {
    catalogReads += 1;
  }
  return Effect.succeed(new Response("not found", { status: 404 }));
};

const handle = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = new URL(request.url, "http://stand-in");
  const answered = yield* request.text.pipe(
    Effect.flatMap((body) => answer(request.method, url, body)),
    Effect.catchCause((cause) =>
      Effect.succeed(
        Response.json({ error: String(Cause.squash(cause)) }, { status: 500 }),
      ),
    ),
  );
  return HttpServerResponse.text(
    yield* Effect.promise(async () => answered.text()),
    {
      status: answered.status,
      contentType: answered.headers.get("content-type") ?? "application/json",
    },
  );
});

export const lakeStandIn = HttpRouter.serve(HttpRouter.add("*", "*", handle), {
  disableLogger: true,
  disableListenLog: true,
});
