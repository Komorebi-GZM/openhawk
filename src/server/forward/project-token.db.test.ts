import { expect } from "@effect/vitest";
import { Effect, Ref, Result } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import type { Database } from "../../db/database.ts";
import { databaseLayer } from "../../db/database.ts";
import { tokenDigest } from "../ingest/project-tokens.ts";
import {
  dialectSql,
  onEachDatabase,
  TestDatabase,
} from "../testing/databases.ts";
import { freshTokens } from "../testing/token-cache.ts";
import { IsProjectToken, projectTokensIn } from "./project-token.ts";
import { send } from "./send.ts";

const PROJECT = "Zk3_oldProjectToken-withoutAPrefix012345678";
const PERSONAL = "Yk3_oldPersonalKey-withoutAPrefix0123456789";
const EVENTS = "/i/v1/analytics/events";

const forwarded = (database: Database, path: string, authorization: string) =>
  Effect.gen(function* () {
    const sent = yield* Ref.make<readonly (string | undefined)[]>([]);
    const client = HttpClient.make((request) =>
      Ref.update(sent, (all) => [
        ...all,
        request.headers["authorization"],
      ]).pipe(
        Effect.as(HttpClientResponse.fromWeb(request, new Response("ok"))),
      ),
    );
    const outcome = yield* send(
      new Request(`https://openhawk.test${path}`, {
        method: "POST",
        headers: { authorization },
      }),
      "https://us.i.example.com",
      null,
    ).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provideService(
        IsProjectToken,
        projectTokensIn(database, freshTokens()),
      ),
      Effect.result,
    );
    return { sent: yield* Ref.get(sent), outcome };
  });

onEachDatabase("A token without a prefix sent on to PostHog", (it) => {
  const withProject = Effect.gen(function* () {
    for (const token of [PROJECT, "epat_member"]) {
      const digest = yield* tokenDigest(token);
      yield* dialectSql({
        postgres: `insert into projects (token, name) values ('${token}', 'old')`,
        d1: `insert into projects (token, token_digest, name) values ('${token}', '${digest}', 'old')`,
      });
    }
    return Result.succeed((yield* TestDatabase).layer);
  });

  it.effect("is kept on capture v1 paths when it is a project's", () =>
    Effect.gen(function* () {
      const database = yield* withProject;
      for (const [path, authorization] of [
        [EVENTS, `Bearer ${PROJECT}`],
        [EVENTS, `bearer   ${PROJECT}`],
        ["/i/v1/logs", `Bearer ${PROJECT}`],
      ] as const) {
        const { sent } = yield* forwarded(database, path, authorization);
        expect(sent).toEqual([authorization]);
      }
    }),
  );

  it.effect.each([
    { path: EVENTS, authorization: `Bearer ${PERSONAL}` },
    { path: EVENTS, authorization: `bearer  ${PERSONAL}` },
    { path: EVENTS, authorization: `Bearer ${PROJECT} ${PERSONAL}` },
    { path: EVENTS, authorization: "Bearer epat_member" },
    { path: EVENTS, authorization: "Bearer signed.member.jwt" },
    { path: EVENTS, authorization: `Basic ${PROJECT}` },
    { path: "/flags/?v=2", authorization: `Bearer ${PROJECT}` },
    { path: "/i/v0/e/", authorization: `Bearer ${PROJECT}` },
  ])("is left out of $path as $authorization", ({ path, authorization }) =>
    Effect.gen(function* () {
      const { sent } = yield* forwarded(
        yield* withProject,
        path,
        authorization,
      );
      expect(sent).toEqual([undefined]);
    }),
  );

  it.effect("is left out without a lookup when it's too long for a token", () =>
    Effect.gen(function* () {
      const { sent } = yield* forwarded(
        databaseLayer({}),
        EVENTS,
        `Bearer ${"a".repeat(65)}`,
      );
      expect(sent).toEqual([undefined]);
    }),
  );

  it.effect("is not sent on while the projects can't be read", () =>
    Effect.gen(function* () {
      const { sent, outcome } = yield* forwarded(
        databaseLayer({}),
        EVENTS,
        `Bearer ${PROJECT}`,
      );
      expect(sent).toEqual([]);
      expect(outcome).toMatchObject({
        failure: { _tag: "Unreachable", reason: "ProjectTokenNotRead" },
      });
    }),
  );
});
