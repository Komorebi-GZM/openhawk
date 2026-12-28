import { Data, Effect, Schema } from "effect";
import { HttpClientRequest } from "effect/http";

import type { StreamRecord } from "../src/server/storage/stream-record.ts";
import { decodeStreamRecord } from "../src/server/storage/stream-record.ts";
import { dataFusionForSqlite } from "../src/server/testing/datafusion-sqlite.ts";
import { issueArchive } from "../src/server/testing/issue-archive.ts";
import { hawkqlSyntax } from "../src/server/testing/sql-archive.ts";
import { StandInFold } from "./stand-in-fold.ts";

class StandInRefused extends Data.TaggedError("StandInRefused")<{
  readonly message: string;
}> {}

const parsed = (body: string) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(body);

let events: StreamRecord[] = [];

export const projectRows = (id: number) =>
  events.filter((row) => row.project_id === id);
export const dropProject = (id: number) => {
  events = events.filter((row) => row.project_id !== id);
};

export const append = (body: string) =>
  Effect.gen(function* () {
    const value = yield* parsed(body);
    if (!Array.isArray(value)) {
      return yield* new StandInRefused({ message: "Expected a stream batch" });
    }
    const rows = yield* Effect.forEach(value, (row) =>
      Effect.fromResult(decodeStreamRecord(row)),
    );
    yield* (yield* StandInFold)(rows);
    events.push(...rows);
    return yield* Effect.void;
  });

export const queryLake = (body: string) =>
  Effect.gen(function* () {
    const value = yield* parsed(body);
    if (
      value === null ||
      typeof value !== "object" ||
      !("query" in value) ||
      typeof value.query !== "string"
    ) {
      return yield* new StandInRefused({ message: "Expected a lake query" });
    }
    const { lake, client } = issueArchive(events, (sql) =>
      dataFusionForSqlite(hawkqlSyntax(sql)),
    );
    const request = HttpClientRequest.post(lake.catalog.sqlUrl).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        warehouse: lake.catalog.warehouse,
        query: value.query,
      }),
    );
    const response = yield* client.execute(request);
    return new Response(yield* response.text, {
      status: response.status,
      headers: { "content-type": "application/json" },
    });
  });
