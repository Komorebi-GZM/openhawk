import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiSchema } from "effect/http-api";

import {
  BadRequest,
  Forbidden,
  MethodNotAllowed,
  Query,
  ServerError,
  Unavailable,
  apiError,
} from "./api-schemas.ts";
import { Unlisted } from "./envelope.ts";

const Project = { project_id: Schema.String };

export const SymbolUploadEndpoint = HttpApiEndpoint.put(
  "uploadSymbolSet",
  "/:project_id/error_tracking/symbol_sets/:id/upload",
  {
    params: { ...Project, id: Schema.String },
    query: { token: Query },
    payload: Schema.Uint8Array.pipe(
      HttpApiSchema.asUint8Array({ contentType: "application/octet-stream" }),
    ),
    success: HttpApiSchema.Empty(200),
    error: [
      BadRequest,
      Forbidden,
      MethodNotAllowed,
      apiError(411),
      apiError(413),
      ServerError,
      Unavailable,
    ],
  },
).annotateMerge(Unlisted);
