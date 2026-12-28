import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";

import { Unlisted } from "./envelope.ts";
import { Json } from "./json-schema.ts";

const SchemaDocument = [
  Json,
  Schema.String.pipe(
    HttpApiSchema.asText({ contentType: "application/vnd.oai.openapi" }),
  ),
  Schema.String.pipe(
    HttpApiSchema.asText({ contentType: "application/vnd.oai.openapi+json" }),
  ),
] as const;

export const SchemaGroup = HttpApiGroup.make("schema")
  .annotateMerge(Unlisted)
  .add(
    HttpApiEndpoint.get("getSchema", "/api/schema", {
      success: SchemaDocument,
    }),
    HttpApiEndpoint.head("headSchema", "/api/schema", {
      success: SchemaDocument,
    }),
  );
