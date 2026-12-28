import { Predicate } from "effect";
import { stringifyIcebergJson, parseIcebergJson } from "icebird/src/json.js";

import type { TableMetadata } from "../../cloud/lake/iceberg.ts";
import { LAKE_NAMESPACE, LAKE_TABLE } from "../../cloud/lake/lake.ts";
import {
  IDENTITY_BUILD_TABLE,
  IDENTITY_NAMESPACE,
} from "../storage/identity-build.ts";

export const CATALOG_URL = "http://identity-catalog.invalid/catalog";
const prefix = "local";
const namespacesPath = `/catalog/v1/${prefix}/namespaces`;
export const tablesPath = `${namespacesPath}/${IDENTITY_NAMESPACE}/tables`;
export const tablePath = `${tablesPath}/${IDENTITY_BUILD_TABLE}`;
export const eventsTablePath = `${namespacesPath}/${LAKE_NAMESPACE}/tables/${LAKE_TABLE}`;
export const BUCKET = "lake";
export const location = `s3://${BUCKET}/__r2_data_catalog/${IDENTITY_NAMESPACE}/${IDENTITY_BUILD_TABLE}`;
export const LAKE_TOKEN = "basin-token";
export const catalogConfig = { defaults: {}, overrides: { prefix } };

export const json = (body: unknown, status = 200) =>
  new Response(stringifyIcebergJson(body), {
    status,
    headers: { "content-type": "application/json" },
  });
export const failure = (code: number, type: string) =>
  json({ error: { code, type, message: type } }, code);

export const eventsTable = (events: TableMetadata | undefined) =>
  events === undefined
    ? failure(404, "NoSuchTableException")
    : json({
        "metadata-location": `${events.location}/metadata/v1.metadata.json`,
        metadata: events,
        config: {},
      });

export const handlesNamespace = (method: string, path: string) =>
  (method === "POST" && path === namespacesPath) ||
  (path.startsWith(`${namespacesPath}/`) &&
    !path.startsWith(`${namespacesPath}/${IDENTITY_NAMESPACE}/`));
export const namespaceRequest = (
  state: { readonly namespaces: Set<string>; readonly forbidden: string[] },
  method: string,
  path: string,
  body: string,
) => {
  if (method !== "POST" || path !== namespacesPath) {
    state.forbidden.push(`${method} ${path}`);
    return failure(403, "ForbiddenException");
  }
  const request: unknown = parseIcebergJson(body);
  const parts = Predicate.isObject(request) ? request["namespace"] : [];
  const name = Array.isArray(parts) ? parts.join(".") : "";
  if (name !== IDENTITY_NAMESPACE) {
    state.forbidden.push(`${method} ${path} ${name}`);
    return failure(403, "ForbiddenException");
  }
  if (state.namespaces.has(name)) {
    return failure(409, "AlreadyExistsException");
  }
  state.namespaces.add(name);
  return json({ namespace: [name], properties: {} });
};

type IcebergSchema = TableMetadata["schemas"][number];
export const isIcebergSchema = (value: unknown): value is IcebergSchema =>
  Predicate.isObject(value) && Array.isArray(value["fields"]);

export const bodyText = (body: RequestInit["body"]) => {
  if (typeof body === "string") {
    return body;
  }
  if (body === undefined || body === null) {
    return "";
  }
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    return new TextDecoder().decode(body);
  }
  throw new Error("Unsupported catalog request body");
};

export const createdMetadata = (schema: IcebergSchema): TableMetadata => ({
  "format-version": 2,
  "table-uuid": crypto.randomUUID(),
  location,
  "last-sequence-number": 0,
  "last-updated-ms": Date.now(),
  "last-column-id": Math.max(...schema.fields.map((field) => field.id)),
  "current-schema-id": 0,
  schemas: [{ ...schema, "schema-id": 0 }],
  "default-spec-id": 0,
  "partition-specs": [{ "spec-id": 0, fields: [] }],
  "last-partition-id": 999,
  "sort-orders": [{ "order-id": 0, fields: [] }],
  "default-sort-order-id": 0,
  properties: {},
  "current-snapshot-id": -1,
  snapshots: [],
  "snapshot-log": [],
  "metadata-log": [],
  refs: {},
});
