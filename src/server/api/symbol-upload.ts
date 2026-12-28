import { Effect, Option } from "effect";
import { HttpServerRequest } from "effect/http";

import { SymbolSets } from "../../symbol-sets/symbol-sets.ts";
import { isDigits, isUuid } from "../lib/ids.ts";
import { SymbolStore } from "../storage/symbol-store.ts";
import { hashSecret } from "./auth.ts";
import { apiFailures } from "./envelope-live.ts";
import { ApiError, invalidInput } from "./errors.ts";
import {
  MAX_SYMBOL_SET_BYTES,
  MAX_SYMBOL_SET_LABEL,
} from "./symbol-set-rules.ts";

const uploadRefused = () =>
  new ApiError({
    status: 403,
    type: "authentication_error",
    code: "permission_denied",
    detail: "This upload URL is invalid or has expired.",
  });

const lengthRequired = () =>
  new ApiError({
    status: 411,
    type: "invalid_request",
    code: "length_required",
    detail: "Send the symbol set with a Content-Length header.",
  });

const tooLarge = () =>
  new ApiError({
    status: 413,
    type: "invalid_request",
    code: "file_too_large",
    detail: `Symbol sets larger than ${MAX_SYMBOL_SET_LABEL} cannot be uploaded.`,
  });

const declaredLength = (
  request: HttpServerRequest.HttpServerRequest,
): number | undefined => {
  const header = request.headers["content-length"] ?? "";
  return isDigits(header) ? Number(header) : undefined;
};

interface SymbolUploadRequest {
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly params: { readonly project_id: string; readonly id: string };
}

export const uploadSymbolSet = ({
  request,
  params: { project_id: project, id },
}: SymbolUploadRequest) =>
  Effect.gen(function* symbolUploadRequest() {
    const token = new URL(request.originalUrl).searchParams.get("token") ?? "";
    if (token === "" || !isUuid(id) || !isDigits(project)) {
      return yield* uploadRefused();
    }
    const tokenHash = yield* hashSecret(token);
    const projectId = Number(project);
    const sets = yield* SymbolSets;
    const pending = yield* sets.pending({ projectId, id, tokenHash });
    if (Option.isNone(pending)) {
      return yield* uploadRefused();
    }
    const row = pending.value;
    const { body } = yield* HttpServerRequest.toWeb(request);
    const length = declaredLength(request);
    if (length === undefined || body === null) {
      return yield* lengthRequired();
    }
    if (length > MAX_SYMBOL_SET_BYTES) {
      return yield* tooLarge();
    }
    if (row.contentLength !== null && row.contentLength !== length) {
      return yield* invalidInput(
        `The upload is ${length} bytes, but ${row.contentLength} were declared.`,
      );
    }
    const store = yield* SymbolStore;
    yield* store.put(row.storageKey, body);
    const kept = yield* sets.byIds(projectId, [id.toLowerCase()]);
    if (
      kept.some(({ storageKey, pendingKey }) =>
        [storageKey, pendingKey].includes(row.storageKey),
      )
    ) {
      return yield* Effect.void;
    }
    yield* store.remove([row.storageKey]);
    return yield* uploadRefused();
  }).pipe(apiFailures);
