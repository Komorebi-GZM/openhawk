import { PgClient } from "@effect/sql-pg";
import { Context, Effect, Layer, Option, Schema } from "effect";
import type { SqlError } from "effect/sql/SqlError";

import { postgresDatabase } from "../../db/database.ts";
import type { DatabaseLayer } from "../../db/database.ts";
import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { EventSink, StorageError } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { pipelineEventSink } from "../storage/pipeline-sink.ts";
import { ReplayStore } from "../storage/replay-store.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { SymbolStore } from "../storage/symbol-store.ts";
import { makeSymbolCaches } from "../storage/symbolicator.ts";
import { commitPage } from "./commit-page.ts";
import { freshTokens } from "./token-cache.ts";

export const sentProperties = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
export const sentRows: StreamRecord[] = [];
export const resetSentRows = () => {
  sentRows.length = 0;
};

export const ProjectedStream = Layer.effect(
  EventSink,
  Effect.gen(function* () {
    const crypto = yield* Layer.build(WebCryptoLayer);
    const sql = Option.getOrThrow(
      yield* Effect.serviceOption(PgClient.PgClient),
    );
    const store = yield* ReplayStore;
    const pg = postgresDatabase(Layer.succeed(PgClient.PgClient, sql));
    const symbols = Option.map(
      yield* Effect.serviceOption(SymbolStore),
      (symbolStore) => ({
        store: symbolStore,
        caches: makeSymbolCaches(),
      }),
    );
    return EventSink.of({
      write: (events, options) =>
        Effect.gen(function* () {
          const rows: StreamRecord[] = [];
          const sink = pipelineEventSink(
            { database: pg, tokens: freshTokens() },
            pipelineEventStream({
              send(batch) {
                rows.push(...structuredClone(batch));
                return Promise.resolve();
              },
            }),
            store,
            Option.getOrUndefined(symbols),
          );
          yield* sink.write(
            events.map((event) => ({
              ...event,
              timestamp: new Date(event.timestamp).toISOString(),
              receivedAt: new Date(event.receivedAt).toISOString(),
            })),
            options,
          );
          if (rows.length === 0) {
            return;
          }
          sentRows.push(...rows);
          const next = {
            table: "test-stream",
            parent: "1",
            child: null,
            offset: 0,
          };
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`create temporary table basin_cursor (like public.basin_cursor including all) on commit drop`;
                yield* sql`create temporary table basin_lanes (like public.basin_lanes including all) on commit drop`;
                if (!(yield* commitPage(sql, null, { next, rows }))) {
                  return yield* Effect.die(
                    new Error("Expected isolated test cursor"),
                  );
                }
                return yield* Effect.void;
              }),
            )
            .pipe(
              Effect.provideContext(crypto),
              Effect.catchTag("SqlError", (cause) =>
                Effect.fail(new StorageError({ cause })),
              ),
              Effect.catch((error) =>
                error instanceof StorageError
                  ? Effect.fail(error)
                  : Effect.die(error),
              ),
            );
        }),
    });
  }),
);

const eventSinkPerWrite = (
  layer: Layer.Layer<EventSink, SqlError>,
): EventSink["Service"] =>
  EventSink.of({
    write: (events, options) =>
      Effect.scoped(
        Effect.flatMap(Layer.build(layer), (context) =>
          Context.get(context, EventSink).write(events, options),
        ),
      ).pipe(
        Effect.catchTag("SqlError", (cause) =>
          Effect.fail(new StorageError({ cause })),
        ),
      ),
  });

export const projectedSink = (
  pg: DatabaseLayer,
  replays: ReplayStore["Service"],
  symbols?: SymbolStore["Service"],
) =>
  eventSinkPerWrite(
    ProjectedStream.pipe(
      Layer.provide(
        Layer.mergeAll(
          pg,
          Layer.succeed(ReplayStore, replays),
          symbols === undefined
            ? Layer.empty
            : Layer.succeed(SymbolStore, symbols),
        ),
      ),
    ),
  );

let counter = 0;
export const recordingSnapshot = (
  sessionId: string,
  windowId: string,
  times: readonly number[],
): IngestEvent => {
  counter += 1;
  return {
    token: "phc_test",
    uuid: `0193f6d2-7c1e-7000-8000-${String(counter).padStart(12, "0")}`,
    event: "$snapshot",
    distinctId: "user-1",
    properties: {
      $session_id: sessionId,
      $window_id: windowId,
      $snapshot_data: times.map((timestamp) => ({ type: 3, timestamp })),
    },
    timestamp: "2026-12-07T12:00:00Z",
    receivedAt: "1970-01-01T00:00:01Z",
  };
};
