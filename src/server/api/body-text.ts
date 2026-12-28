import { ByteSize, Effect } from "effect";
import type { HttpServerRequest } from "effect/http";
import { HttpIncomingMessage } from "effect/http";

import { isBodyTooLarge, MAX_BODY_BYTES } from "../ingest/decode-body.ts";
import type { ApiError } from "./errors.ts";
import { invalidInput } from "./errors.ts";

export const bodyText = (
  request: HttpServerRequest.HttpServerRequest,
  unreadable: () => ApiError,
) =>
  request.text.pipe(
    Effect.mapError((error) =>
      isBodyTooLarge(error)
        ? invalidInput(
            `The request body is larger than ${MAX_BODY_BYTES} bytes.`,
          )
        : unreadable(),
    ),
    Effect.provideService(
      HttpIncomingMessage.MaxBodySize,
      ByteSize.bytes(MAX_BODY_BYTES),
    ),
  );
