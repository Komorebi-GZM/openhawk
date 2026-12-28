import { DateTime, Duration, Effect, Schema } from "effect";

import { Timestamp } from "../src/server/api/row-schemas.ts";
import { portableSql } from "./database.ts";
import { E2EProject, literal, rows } from "./openhawk.ts";

const Span = Schema.Struct({ first: Timestamp, last: Timestamp });
const CreatedSpan = Schema.Struct({ ...Span.fields, created: Timestamp });

const monthEarlier = (at: DateTime.Utc) =>
  literal(DateTime.formatIso(DateTime.subtract(at, { days: 31 })));

export const agedPastRetention = Effect.fn("agedPastRetention")(
  function* agedPastRetention(sessionId: string) {
    const { id } = yield* E2EProject;
    const recording = `project_id = ${id} and session_id = ${literal(sessionId)}`;
    const spans = yield* rows(
      Span,
      portableSql(
        `select first_timestamp as first, last_timestamp as last from session_recordings where ${recording}`,
      ),
    );
    for (const { first, last } of spans) {
      yield* portableSql(
        `update session_recordings set first_timestamp = ${monthEarlier(first)}, last_timestamp = ${monthEarlier(last)} where ${recording}`,
      );
    }
    return yield* portableSql(
      `select session_id as session from session_recordings where ${recording} and expires_at < ${literal(new Date().toISOString())}`,
    );
  },
);

const secondsFromCreated = ({
  created,
  first,
  last,
}: typeof CreatedSpan.Type) =>
  [first, last].map((at) => Duration.toSeconds(DateTime.distance(created, at)));

export const offsetsFromCreated = Effect.fn("offsetsFromCreated")(
  function* offsetsFromCreated(sessionId: string) {
    const { id } = yield* E2EProject;
    const recording = `r.project_id = ${id} and r.session_id = ${literal(sessionId)}`;
    const recordings = yield* rows(
      CreatedSpan,
      portableSql(
        `select r.first_timestamp as first, r.last_timestamp as last, r.created_at as created from session_recordings r where ${recording}`,
      ),
    );
    const blocks = yield* rows(
      CreatedSpan,
      portableSql(
        `select b.start_time as first, b.start_time as last, r.created_at as created from session_recording_blocks b join session_recordings r on r.project_id = b.project_id and r.session_id = b.session_id where ${recording}`,
      ),
    );
    return {
      recordings: recordings.map((row) => secondsFromCreated(row)),
      blocks: blocks.map((row) => secondsFromCreated(row)),
    };
  },
);
