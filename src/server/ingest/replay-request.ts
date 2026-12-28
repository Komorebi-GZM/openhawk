import { Effect, Predicate } from "effect";

import { sessionIdOf } from "../../shared/session-ids.ts";
import { jsonBytes } from "../lib/bytes.ts";
import { isSessionId } from "../storage/replay-store.ts";
import { nonEmptyText } from "../storage/values.ts";
import type { CaptureRequest, CheckedEvent } from "./envelope.ts";
import { recordingSentAt } from "./envelope.ts";
import { BadRequest } from "./errors.ts";

export const MAX_REPLAY_SESSIONS = 10;
export const MAX_REPLAY_BLOCK_BYTES = 8 * 1024 * 1024;

const LINE_OVERHEAD_BYTES = 4;

const refuse = (message: string) => Effect.fail(new BadRequest({ message }));

const sessionOf = (properties: Readonly<Record<string, unknown>>) => {
  const text = nonEmptyText(properties["$session_id"]);
  return text !== undefined && isSessionId(text) ? text : undefined;
};

const inSession = (
  { raw, distinctId }: CheckedEvent,
  $session_id: string,
): CheckedEvent => ({
  distinctId,
  raw: { ...raw, properties: { ...raw.properties, $session_id } },
});

const withFirstSession = (request: CaptureRequest): CaptureRequest => {
  const first = sessionOf(request.events[0]?.raw.properties ?? {});
  return first === undefined
    ? request
    : {
        ...request,
        events: request.events.map((event) =>
          sessionOf(event.raw.properties ?? {}) === undefined
            ? inSession(event, first)
            : event,
        ),
      };
};

export const recordingRequest = (request: CaptureRequest): CaptureRequest =>
  withFirstSession(recordingSentAt(request));

export const checkReplayRequest = (
  request: CaptureRequest,
): Effect.Effect<void, BadRequest> => {
  const sessions = new Set<string>();
  let blockBytes = 0;
  for (const { raw } of withFirstSession(request).events) {
    const properties = raw.properties ?? {};
    const data: unknown = properties["$snapshot_data"];
    if (!Predicate.isObjectOrArray(data)) {
      return refuse("replay event submitted without snapshot data");
    }
    const sessionId = sessionOf(properties);
    if (sessionId !== undefined) {
      sessions.add(sessionIdOf(sessionId));
    }
    const windowId = nonEmptyText(properties["$window_id"]);
    if (raw.event === "$snapshot" && sessionId !== undefined) {
      const lineId = jsonBytes(windowId ?? sessionId) + LINE_OVERHEAD_BYTES;
      for (const item of Array.isArray(data) ? data : [data]) {
        blockBytes += lineId + jsonBytes(item);
      }
    }
    if (blockBytes > MAX_REPLAY_BLOCK_BYTES) {
      return refuse(
        `replay request would store more than ${MAX_REPLAY_BLOCK_BYTES} bytes`,
      );
    }
  }
  return sessions.size > MAX_REPLAY_SESSIONS
    ? refuse(`replay request names more than ${MAX_REPLAY_SESSIONS} sessions`)
    : Effect.void;
};
