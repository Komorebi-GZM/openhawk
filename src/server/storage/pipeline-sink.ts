import { Clock, Effect, Layer, Predicate, Result } from "effect";

import type { DatabaseLayer } from "../../db/database.ts";
import { SymbolSets } from "../../symbol-sets/symbol-sets.ts";
import {
  analyzeException,
  withCutMessages,
} from "../errors/exception-properties.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import {
  EventSink,
  PipelineError,
  StorageError,
} from "../ingest/event-sink.ts";
import { retryThroughFailover } from "../ingest/failover-retry.ts";
import {
  isLookupTimeout,
  retryLookupTimeout,
} from "../ingest/lookup-budget.ts";
import { TokenCache } from "../ingest/token-authority.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { withAiDetails } from "./ai-details.ts";
import { deliverPrepared } from "./capture-delivery.ts";
import { withClientIp } from "./client-ip.ts";
import type { DropReason } from "./dropped-events.ts";
import { dropReason } from "./dropped-events.ts";
import { recordWithSentAt } from "./event-record.ts";
import type { EventStream } from "./event-stream.ts";
import type { Projects } from "./pipeline-projects.ts";
import { captureProjects, lastKnownProjects } from "./pipeline-projects.ts";
import type { ReplayStore } from "./replay-store.ts";
import type { BoundedStream, SendBound } from "./send-bound.ts";
import { CAPTURE_DEADLINE_MS, LOOKUP_DEADLINE_MS } from "./send-bound.ts";
import type { SessionChunk } from "./snapshots.ts";
import { toSnapshotChunks } from "./snapshots.ts";
import { storedProperties } from "./stored-properties.ts";
import { pages } from "./stream-pages.ts";
import {
  checkActor,
  checkRecordingSession,
  decodeStreamRecord,
  MAX_STREAM_ROW_BYTES,
  propertiesJson,
  REPLAY_CLEANUP,
  streamRowBytes,
} from "./stream-record.ts";
import type { StreamRecord } from "./stream-record.ts";
import { prepareReplay } from "./stream-replay.ts";
import type { SymbolStore } from "./symbol-store.ts";
import type { SymbolCaches, SymbolicatorService } from "./symbolicator.ts";
import { makeSymbolResolver } from "./symbolicator.ts";
import { warnUnknownTokens } from "./unknown-tokens.ts";
import { nonEmptyText } from "./values.ts";

const MAX_FINGERPRINT_RECORD_PARTS = 10_000;
const badRequest = () => new PipelineError({ status: 400 });

const storageError = (cause: StorageError["cause"]) =>
  new StorageError({ cause });

const checked = <Value, Failure>(
  operation: () => Result.Result<Value, Failure>,
) =>
  Effect.suspend(() =>
    Effect.fromResult(Result.mapError(operation(), badRequest)),
  );

const locate = (
  incoming: readonly IngestEvent[],
  projects: Projects,
  started: number,
  symbols?: SymbolicatorService,
  caches?: SymbolCaches,
) => {
  const located = withClientIp(incoming, projects.anonymizing);
  return Effect.gen(function* locateBatch() {
    let timedOut = false;
    const events =
      symbols === undefined
        ? located
        : yield* symbols.resolve(
            located,
            projects.ids,
            () => {
              timedOut = true;
            },
            started,
          );
    return {
      events,
      submitted: incoming,
      grouping: caches && { cache: caches.grouping, timedOut },
    };
  });
};

const prepareCapture = Effect.fnUntraced(function* prepared(
  {
    events,
    submitted,
    grouping,
  }: {
    events: readonly IngestEvent[];
    submitted: readonly IngestEvent[];
    grouping?:
      | { cache: SymbolCaches["grouping"]; timedOut: boolean }
      | undefined;
  },
  projects: Projects,
  replay: boolean,
) {
  yield* warnUnknownTokens(events, projects.ids);
  const snapshots: IngestEvent[] = [];
  const positions = new Map<string, number>();
  const dropped: DropReason[] = [];
  const oversized: string[] = [];
  const located = yield* checked(() =>
    Result.gen(function* sent() {
      const out: StreamRecord[] = [];
      for (const [request_index, item] of events.entries()) {
        const project_id = projects.ids.get(item.token);
        if (
          project_id === undefined ||
          item.event === "$performance_event" ||
          item.event === "$$heatmap" ||
          item.event === "$$client_ingestion_warning"
        ) {
          continue;
        }
        if (replay && item.event === "$snapshot") {
          if (!projects.recording.has(item.token)) {
            continue;
          }
          const session = item.properties["$session_id"];
          yield* checkActor(item.distinctId);
          yield* checkRecordingSession(session);
          const key = JSON.stringify([project_id, session]);
          if (!positions.has(key)) {
            positions.set(key, request_index);
          }
          snapshots.push(item);
          continue;
        }
        if (replay && item.properties["$snapshot_data"] !== undefined) {
          return yield* Result.fail(badRequest());
        }
        const reason = dropReason(item);
        if (reason !== undefined) {
          dropped.push(reason);
          continue;
        }
        out.push(
          yield* recordWithSentAt(
            {
              process_person: item.properties["$process_person_profile"],
              kind: "event",
              request_index,
              project_id,
              uuid: item.uuid.toLowerCase(),
              event: item.event,
              distinct_id: item.distinctId,
              timestamp: item.timestamp,
              received_at: item.receivedAt,
              session_id: nonEmptyText(item.properties["$session_id"]) ?? null,
            },
            storedProperties(item.event, item.properties),
            item,
          ),
        );
      }
      return out;
    }),
  );
  const rows = [...(yield* withAiDetails(located, events))];
  let recorded = 0;
  for (const [index, row] of rows.entries()) {
    if (row.event !== "$exception") {
      continue;
    }
    const source = events[row.request_index];
    if (!source) {
      return yield* badRequest();
    }
    const details = yield* analyzeException(
      source.properties,
      submitted[row.request_index]?.properties,
      grouping && { ...grouping, projectId: row.project_id },
      recorded < MAX_FINGERPRINT_RECORD_PARTS,
    );
    recorded += details.group?.record.length ?? 0;
    const properties = storedProperties(row.event, details.properties);
    rows[index] = yield* checked(() =>
      Result.gen(function* described() {
        const whole = yield* recordWithSentAt(
          { ...row, fingerprint: details.group?.fingerprint ?? null },
          properties,
          source,
        );
        return streamRowBytes(whole) > MAX_STREAM_ROW_BYTES
          ? yield* recordWithSentAt(whole, withCutMessages(properties), source)
          : whole;
      }),
    );
  }
  const chunks = yield* checked(() =>
    Result.succeed(toSnapshotChunks(snapshots, projects.ids)),
  );
  if (
    !snapshots.every(({ properties }) =>
      Predicate.isObjectOrArray(properties["$snapshot_data"]),
    )
  ) {
    return yield* badRequest();
  }
  const live = yield* checked(() =>
    Result.gen(function* kept() {
      const out: SessionChunk[] = [];
      for (const chunk of chunks) {
        if (
          projects.erased?.get(chunk.projectId)?.has(chunk.sessionId) !== true
        ) {
          out.push(chunk);
          continue;
        }
        const request_index = positions.get(
          JSON.stringify([chunk.projectId, chunk.sessionId]),
        );
        const source =
          request_index === undefined ? undefined : events[request_index];
        if (!source) {
          return yield* Result.fail(badRequest());
        }
        rows.push(
          yield* decodeStreamRecord({
            kind: "recording",
            event: "$recording_info",
            project_id: chunk.projectId,
            session_id: chunk.sessionId,
            distinct_id: "$cleanup",
            uuid: chunk.uuid,
            properties: REPLAY_CLEANUP,
            timestamp: source.receivedAt,
            received_at: source.receivedAt,
            request_index,
          }),
        );
      }
      return out;
    }),
  );
  const infos = yield* prepareReplay(live).pipe(Effect.mapError(badRequest));
  const batches = yield* checked(() =>
    Result.gen(function* batched() {
      for (const info of infos) {
        const request_index = positions.get(
          JSON.stringify([info.projectId, info.sessionId]),
        );
        const source =
          request_index === undefined ? undefined : events[request_index];
        if (!source) {
          return yield* Result.fail(badRequest());
        }
        rows.push(
          yield* decodeStreamRecord({
            kind: "recording",
            request_index,
            project_id: info.projectId,
            uuid: info.uuid,
            event: "$recording_info",
            distinct_id: info.distinctId,
            properties: yield* propertiesJson(info),
            timestamp: source.timestamp,
            received_at: source.receivedAt,
            session_id: info.sessionId,
          }),
        );
      }
      return yield* pages(
        rows.toSorted(
          (left, right) => left.request_index - right.request_index,
        ),
        oversized,
      );
    }),
  );
  return { batches, recordings: live, dropped, oversized };
});

export const deliverCapture = (
  incoming: readonly IngestEvent[],
  projects: Projects,
  replay: boolean,
  stream: BoundedStream,
  store: ReplayStore["Service"],
) =>
  prepareCapture(
    {
      events: withClientIp(incoming, projects.anonymizing),
      submitted: incoming,
    },
    projects,
    replay,
  ).pipe(Effect.flatMap((ready) => deliverPrepared(ready, stream, store)));

export interface CaptureSymbols {
  readonly store: SymbolStore["Service"];
  readonly caches: SymbolCaches;
  readonly keepAlive?: (work: Promise<unknown>) => void;
}

const captureResolver = (pg: DatabaseLayer, symbols: CaptureSymbols) =>
  makeSymbolResolver({
    store: symbols.store,
    caches: symbols.caches,
    ...(symbols.keepAlive === undefined
      ? {}
      : { keepAlive: symbols.keepAlive }),
    lookup: (wanted) =>
      Effect.scoped(
        Effect.flatMap(Layer.build(pg), (context) =>
          SymbolSets.use((sets) => sets.uploaded(wanted)).pipe(
            Effect.provideContext(context),
          ),
        ),
      ),
  });

export interface CaptureDatabase {
  readonly database: DatabaseLayer;
  readonly tokens: TokenCache["Service"];
}

export const pipelineEventSink = (
  { database, tokens }: CaptureDatabase,
  stream: EventStream["Service"],
  store: ReplayStore["Service"],
  symbols?: CaptureSymbols,
  bound: SendBound = {},
) => {
  const resolver =
    symbols === undefined ? undefined : captureResolver(database, symbols);
  return EventSink.of({
    write: (incoming, options) => {
      if (incoming.length === 0) {
        return Effect.void;
      }
      const replay = options?.replay === true;
      const lastKnown = lastKnownProjects(incoming, replay);
      const lookup = captureProjects(database, incoming, replay).pipe(
        Effect.catchIf(isLookupTimeout, lastKnown),
        retryLookupTimeout,
        retryThroughFailover,
        Effect.catch(lastKnown),
        Effect.provideService(TokenCache, tokens),
        Effect.timeoutOrElse({
          duration: LOOKUP_DEADLINE_MS,
          orElse: () =>
            Effect.fail(
              new PipelineError({
                status: 503,
                stage: "lookup",
                reason: "timeout",
              }),
            ),
        }),
      );
      return Effect.flatMap(Clock.currentTimeMillis, (started) => {
        const timed: BoundedStream = {
          append: stream.append,
          bound: { ...bound, deadline: started + CAPTURE_DEADLINE_MS },
        };
        return Effect.scoped(
          Effect.flatMap(Layer.build(WebCryptoLayer), (crypto) =>
            lookup.pipe(
              Effect.flatMap((projects) =>
                locate(
                  incoming,
                  projects,
                  started,
                  resolver,
                  symbols?.caches,
                ).pipe(
                  Effect.flatMap((located) =>
                    prepareCapture(located, projects, replay),
                  ),
                ),
              ),
              Effect.map((ready) => ({ ready, timed })),
              Effect.mapError(storageError),
              Effect.provideContext(crypto),
            ),
          ),
        );
      }).pipe(
        Effect.flatMap(({ ready, timed }) =>
          Effect.mapError(deliverPrepared(ready, timed, store), storageError),
        ),
      );
    },
  });
};
