import { Effect, FileSystem, Path, Schema } from "effect";
import { expect, test } from "effect-playwright/test";
import { SecureRandom } from "effect/crypto";
import { HttpClient, HttpClientRequest } from "effect/http";

import { mintProjectToken } from "../src/server/api/projects.ts";
import { WORKER_LOG } from "./endpoints.ts";
import {
  E2EProject,
  OPENHAWK_URL,
  api,
  e2eProject,
  poll,
  postgresDown,
} from "./openhawk.ts";

const ServerErrorLine = Schema.Struct({
  message: Schema.Literal("server_error"),
  level: Schema.Literal("ERROR"),
  annotations: Schema.Record(Schema.String, Schema.Unknown),
});
const decodeLine = Schema.decodeUnknownSync(
  Schema.fromJsonString(ServerErrorLine),
);

const workerLog = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(yield* path.fromFileUrl(WORKER_LOG));
});

const serverErrorsAfter = (offset: number) =>
  Effect.map(workerLog, (log) =>
    log
      .slice(offset)
      .split("\n")
      .filter((line) => line.includes("ERROR"))
      .map((raw) => ({
        raw,
        annotations: decodeLine(raw.slice(raw.indexOf("{"))).annotations,
      })),
  );

const send = (request: HttpClientRequest.HttpClientRequest) =>
  HttpClient.execute(request).pipe(
    Effect.flatMap((response) =>
      Effect.map(response.text, () => response.status),
    ),
  );

const uuid = SecureRandom.SecureRandom.use((random) => random.uuidV4());

test.describe(() => {
  test.describe.configure({ timeout: 120_000 });
  test.layer(e2eProject("server errors"))((it) => {
    it.effect(
      "each 5xx writes one error line with its route and reason, without the token or query string, and a 2xx or 4xx writes none",
      () =>
        Effect.gen(function* run() {
          const project = yield* E2EProject;
          const marker = `marker-${yield* uuid}`;
          const neverSeen = yield* mintProjectToken;
          const wrongKey = `phx_${yield* uuid}`;
          const start = (yield* workerLog).length;

          expect(
            yield* send(
              HttpClientRequest.post(
                `${OPENHAWK_URL}/e/?ip=1&m=${marker}`,
              ).pipe(
                HttpClientRequest.bodyJsonUnsafe({
                  api_key: project.token,
                  event: "answered 200",
                  distinct_id: marker,
                }),
              ),
            ),
          ).toBe(200);
          expect(
            yield* send(
              HttpClientRequest.post(`${OPENHAWK_URL}/e/?m=${marker}`).pipe(
                HttpClientRequest.bodyText("{not json", "application/json"),
              ),
            ),
          ).toBe(400);
          expect(
            yield* send(
              HttpClientRequest.get(
                `${OPENHAWK_URL}/api/projects/${project.id}/events/?m=${marker}`,
              ).pipe(HttpClientRequest.bearerToken(wrongKey)),
            ),
          ).toBe(401);

          yield* postgresDown;
          expect(
            yield* send(
              HttpClientRequest.post(
                `${OPENHAWK_URL}/e/?ip=1&m=${marker}`,
              ).pipe(
                HttpClientRequest.bodyJsonUnsafe({
                  api_key: neverSeen,
                  event: "answered 503",
                  distinct_id: marker,
                }),
              ),
            ),
          ).toBe(503);
          expect((yield* api(`/events/?limit=1&m=${marker}`)).status).toBe(503);

          yield* poll(serverErrorsAfter(start), (lines) => {
            expect(lines).toHaveLength(2);
          });
          yield* Effect.sleep("2 seconds");
          const lines = yield* serverErrorsAfter(start);
          expect(lines.map((line) => line.annotations)).toEqual([
            {
              method: "POST",
              route: "/e",
              status: 503,
              reason: "StorageError.SqlError.ConnectionError.Error",
              error: "ECONNREFUSED",
            },
            {
              method: "GET",
              route: "/api/projects/:project_id/events",
              status: 503,
              reason: "SqlError.ConnectionError.Error",
              error: "ECONNREFUSED",
            },
          ]);
          for (const { raw } of lines) {
            for (const secret of [
              marker,
              project.token,
              neverSeen,
              project.apiKey,
              wrongKey,
              `/api/projects/${project.id}/`,
            ]) {
              expect(raw).not.toContain(secret);
            }
          }
        }).pipe(Effect.scoped),
    );
  });
});
