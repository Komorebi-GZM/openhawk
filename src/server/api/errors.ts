import { Data } from "effect";
import { HttpServerResponse } from "effect/http";

export class ApiError extends Data.TaggedError("ApiError")<{
  readonly status: number;
  readonly type: string;
  readonly code: string;
  readonly detail: string;
  readonly attr?: string;
  readonly retryAfterSeconds?: number;
  readonly cause?: unknown;
}> {}

export const notAuthenticated = () =>
  new ApiError({
    status: 401,
    type: "authentication_error",
    code: "not_authenticated",
    detail: "Authentication credentials were not provided.",
  });

export const invalidKey = () =>
  new ApiError({
    status: 401,
    type: "authentication_error",
    code: "authentication_failed",
    detail:
      "Personal API key found in request Authorization header is invalid.",
  });

export const noProjectAccess = () =>
  new ApiError({
    status: 403,
    type: "authentication_error",
    code: "permission_denied",
    detail: "You don't have access to the project.",
  });

export const permissionDenied = (detail: string) =>
  new ApiError({
    status: 403,
    type: "authentication_error",
    code: "permission_denied",
    detail,
  });

export const keyLacksProject = (projectId: number) =>
  permissionDenied(
    `API key does not have access to the requested project: ID ${projectId}.`,
  );

export const keyLacksOrganization = (organizationId: string) =>
  permissionDenied(
    `API key does not have access to the requested organization: ID ${organizationId}.`,
  );

export const missingScope = (scope: string) =>
  permissionDenied(`API key missing required scope '${scope}'`);

export const queryTimeout = (detail: string) =>
  new ApiError({
    status: 504,
    type: "server_error",
    code: "query_timeout",
    detail,
  });

export const notFound = (detail = "Not found.") =>
  new ApiError({
    status: 404,
    type: "invalid_request",
    code: "not_found",
    detail,
  });

export const invalidInput = (detail: string, attr?: string) =>
  new ApiError({
    status: 400,
    type: "validation_error",
    code: "invalid_input",
    detail,
    ...(attr === undefined ? {} : { attr }),
  });

export const conflict = (detail: string) =>
  new ApiError({
    status: 409,
    type: "invalid_request",
    code: "conflict",
    detail,
  });

export const methodNotAllowed = (method: string) =>
  new ApiError({
    status: 405,
    type: "invalid_request",
    code: "method_not_allowed",
    detail: `Method "${method}" not allowed.`,
  });

export const amended = (
  error: ApiError,
  change: Partial<Pick<ApiError, "status" | "code" | "retryAfterSeconds">>,
) =>
  new ApiError({
    status: change.status ?? error.status,
    type: error.type,
    code: change.code ?? error.code,
    detail: error.detail,
    ...(error.attr === undefined ? {} : { attr: error.attr }),
    ...((change.retryAfterSeconds ?? error.retryAfterSeconds) === undefined
      ? {}
      : {
          retryAfterSeconds:
            change.retryAfterSeconds ?? error.retryAfterSeconds,
        }),
    ...(error.cause === undefined ? {} : { cause: error.cause }),
  });

export const errorResponse = (
  error: ApiError,
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.jsonUnsafe(
    {
      type: error.type,
      code: error.code,
      detail: error.detail,
      attr: error.attr ?? null,
    },
    {
      status: error.status,
      ...(error.retryAfterSeconds === undefined
        ? {}
        : { headers: { "retry-after": String(error.retryAfterSeconds) } }),
    },
  );

export const validationError = (code: string, detail: string) =>
  new ApiError({ status: 400, type: "validation_error", code, detail });
