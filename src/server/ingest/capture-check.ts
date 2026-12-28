import { Effect, Option, Schema } from "effect";

import { isAiEvent } from "../storage/person-ops.ts";
import { MAX_BATCH_EVENTS, tooLarge } from "./decode-body.ts";
import type { CaptureRequest, CheckedEvent, RawEvent } from "./envelope.ts";
import {
  distinctIdOf,
  RawEngage,
  RawEvent as RawEventSchema,
} from "./envelope.ts";
import { BadRequest, Unauthorized } from "./errors.ts";
import { tokenProblem } from "./token-rule.ts";

const Batch = Schema.Struct({
  token: Schema.optional(Schema.String),
  api_key: Schema.optional(Schema.String),
  sent_at: Schema.optional(Schema.NullOr(Schema.String)),
  batch: Schema.Array(RawEventSchema),
});

const decodeEvents = Schema.decodeUnknownOption(Schema.Array(RawEventSchema));
const decodeEvent = Schema.decodeUnknownOption(RawEventSchema);
const decodeEngage = Schema.decodeUnknownOption(RawEngage);
const decodeBatch = Schema.decodeUnknownOption(Batch);

const badRequest = (message: string) => new BadRequest({ message });
const unauthorized = (message: string) => new Unauthorized({ message });

interface Request {
  readonly events: readonly RawEvent[];
  readonly batchToken: string | undefined;
  readonly sentAt: string | undefined;
}

const readRequest = (payload: unknown, engage: boolean) => {
  if (Array.isArray(payload)) {
    return Option.match(decodeEvents(payload), {
      onNone: () =>
        Effect.fail(
          badRequest(
            "failed to parse request: data did not match any variant of untagged enum RawRequest",
          ),
        ),
      onSome: (events) =>
        Effect.succeed<Request>({
          events,
          batchToken: undefined,
          sentAt: undefined,
        }),
    });
  }
  const batch = decodeBatch(payload);
  const batchToken = Option.map(
    batch,
    (value) => value.token ?? value.api_key,
  ).pipe(Option.getOrUndefined);
  if (Option.isSome(batch) && batchToken !== undefined) {
    return Effect.succeed<Request>({
      events: batch.value.batch,
      batchToken,
      sentAt: batch.value.sent_at ?? undefined,
    });
  }
  const one = decodeEvent(payload);
  if (Option.isSome(one)) {
    return Effect.succeed<Request>({
      events: [one.value],
      batchToken: undefined,
      sentAt: undefined,
    });
  }
  const person = decodeEngage(payload);
  if (engage && Option.isSome(person)) {
    return Effect.succeed<Request>({
      events: [{ ...person.value, event: "$identify" }],
      batchToken: undefined,
      sentAt: undefined,
    });
  }
  return Effect.fail(
    badRequest(
      Option.isSome(person)
        ? "failed to hydrate events from request: non-engage request missing event name attribute"
        : "failed to parse request: data did not match any variant of untagged enum RawRequest",
    ),
  );
};

const eventToken = (event: RawEvent): string | undefined => {
  const root = event.token ?? event.$token ?? event.api_key;
  if (root !== undefined && root !== null) {
    return root;
  }
  const property = event.properties?.["token"];
  return typeof property === "string" ? property : undefined;
};

const requestToken = (request: Request) => {
  if (request.batchToken !== undefined) {
    return Effect.succeed(request.batchToken);
  }
  const tokens = new Set(
    request.events.flatMap((event) => {
      const token = eventToken(event);
      return token === undefined ? [] : [token];
    }),
  );
  if (tokens.size > 1) {
    return Effect.fail(
      unauthorized("batch submitted with inconsistent api_key values"),
    );
  }
  const [token] = tokens;
  return token === undefined
    ? Effect.fail(unauthorized("event submitted without an api_key"))
    : Effect.succeed(token);
};

export const checkCapture = Effect.fnUntraced(function* checkCapture(
  payload: unknown,
  pathname?: string,
) {
  const batch =
    typeof payload === "object" && payload !== null && "batch" in payload
      ? payload.batch
      : payload;
  if (Array.isArray(batch) && batch.length > MAX_BATCH_EVENTS) {
    return yield* tooLarge("too many events in batch");
  }
  const request = yield* readRequest(
    payload,
    pathname?.startsWith("/engage") === true,
  );
  if (request.events.length === 0) {
    return yield* badRequest("request holds no event");
  }
  const wanted =
    pathname?.startsWith("/s") === true
      ? request.events
      : request.events.filter(({ event }) => event !== "$performance_event");
  if (wanted.length === 0) {
    const nothing: CaptureRequest = {
      token: "",
      sentAt: undefined,
      events: [],
    };
    return nothing;
  }
  const token = yield* requestToken({ ...request, events: wanted });
  const problem = tokenProblem(token);
  if (problem !== undefined) {
    return yield* unauthorized(`API key is not valid: ${problem}`);
  }
  const events: CheckedEvent[] = [];
  for (const raw of wanted) {
    if (raw.event === "") {
      return yield* badRequest("event submitted with an empty event name");
    }
    const distinctId = distinctIdOf(raw);
    if (distinctId === undefined) {
      return yield* badRequest("event submitted without a distinct_id");
    }
    events.push({ raw, distinctId });
  }
  const other =
    pathname?.startsWith("/i/v0/ai/") === true
      ? events.find(({ raw }) => !isAiEvent(raw.event))
      : undefined;
  if (other !== undefined) {
    return yield* badRequest(
      `event ${other.raw.event} is not an AI event; send it to the analytics endpoint`,
    );
  }
  const checked: CaptureRequest = { token, sentAt: request.sentAt, events };
  return checked;
});
