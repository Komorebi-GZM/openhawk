import { Schema, SchemaTransformation } from "effect";
import { HttpApiSchema } from "effect/http-api";

import { ApiError } from "./errors.ts";

const DrfErrorBody = Schema.Struct({
  type: Schema.String,
  code: Schema.String,
  detail: Schema.String,
  attr: Schema.NullOr(Schema.String),
}).annotate({ identifier: "Error" });

export const apiError = (status: number) =>
  DrfErrorBody.pipe(
    Schema.decodeTo(
      Schema.declare(
        (input): input is ApiError =>
          input instanceof ApiError && input.status === status,
      ),
      SchemaTransformation.transform({
        decode: (body) =>
          new ApiError({
            status,
            type: body.type,
            code: body.code,
            detail: body.detail,
            ...(body.attr === null ? {} : { attr: body.attr }),
          }),
        encode: (error) => ({
          type: error.type,
          code: error.code,
          detail: error.detail,
          attr: error.attr ?? null,
        }),
      }),
    ),
    HttpApiSchema.status(status),
  );

export const BadRequest = apiError(400);
const Unauthorized = apiError(401);
export const Forbidden = apiError(403);
const NotFound = apiError(404);
export const MethodNotAllowed = apiError(405);
export const Conflict = apiError(409);
export const ServerError = apiError(500);
export const Unavailable = apiError(503);

export const AUTHENTICATED_ERRORS = [
  BadRequest,
  Unauthorized,
  Forbidden,
  NotFound,
  MethodNotAllowed,
  ServerError,
  Unavailable,
] as const;

export const LAKE_READ_ERRORS = [
  ...AUTHENTICATED_ERRORS,
  apiError(429),
  apiError(504),
] as const;
