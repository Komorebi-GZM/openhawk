import { Effect, Predicate } from "effect";
import type { HttpServerRequest } from "effect/http";
import { HttpServerResponse } from "effect/http";
import { OpenApi } from "effect/http-api";

import { OpenHawkApi } from "./definition.ts";

const METHODS: readonly OpenApi.OpenAPISpecMethodName[] = [
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
];

const isSuccess = (status: string) => Number(status) < 300;

const successesOnly = (
  operation: OpenApi.OpenAPISpecOperation,
): OpenApi.OpenAPISpecOperation => ({
  ...operation,
  responses: Object.fromEntries(
    Object.entries(operation.responses).filter(([status]) => isSuccess(status)),
  ),
});

const operationsOf = (item: OpenApi.OpenAPISpecPathItem) =>
  METHODS.flatMap((method) => {
    const operation = item[method];
    return operation === undefined ? [] : [[method, operation] as const];
  });

const refsIn = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.flatMap((item) => refsIn(item));
  }
  if (!Predicate.isObject(value)) {
    return [];
  }
  return Object.entries(value).flatMap(([key, inner]) =>
    key === "$ref" && typeof inner === "string" ? [inner] : refsIn(inner),
  );
};

const flatIntegerEnum = (_key: string, value: unknown): unknown => {
  if (!Predicate.isObject(value) || Array.isArray(value)) {
    return value;
  }
  const { allOf, minimum: _min, maximum: _max, ...rest } = value;
  if (rest["type"] !== "integer" || !Array.isArray(allOf)) {
    return value;
  }
  const only: unknown = allOf[0];
  return allOf.length === 1 &&
    Predicate.isObject(only) &&
    Object.keys(only).join() === "enum"
    ? { ...rest, enum: only["enum"] }
    : value;
};

const reachedSchemas = (spec: Document) => {
  const PREFIX = "#/components/schemas/";
  const schemas = spec.components.schemas;
  const reached = new Set<string>();
  const visit = (refs: readonly string[]) => {
    for (const ref of refs) {
      const name = ref.startsWith(PREFIX) ? ref.slice(PREFIX.length) : "";
      if (name !== "" && !reached.has(name)) {
        reached.add(name);
        visit(refsIn(schemas[name]));
      }
    }
  };
  visit(refsIn(spec.paths));
  return Object.fromEntries(
    Object.entries(schemas).filter(([name]) => reached.has(name)),
  );
};

type Document = Omit<OpenApi.OpenAPISpec, "security">;

const postHogShape = (spec: OpenApi.OpenAPISpec): Document => {
  const paths = Object.fromEntries(
    Object.entries(spec.paths).map(([path, item]) => [
      `${path}/`,
      {
        ...item,
        ...Object.fromEntries(
          operationsOf(item).map(([method, operation]) => [
            method,
            successesOnly(operation),
          ]),
        ),
      },
    ]),
  );
  const tags = [
    ...new Set(
      Object.values(paths).flatMap((item) =>
        operationsOf(item).flatMap(([, operation]) => operation.tags),
      ),
    ),
  ];
  const { security: _security, ...rest } = spec;
  return {
    ...rest,
    paths,
    tags: tags.map((name) => ({ name })),
    components: {
      ...spec.components,
      schemas: reachedSchemas({ ...spec, paths }),
      securitySchemes: Object.fromEntries(
        Object.entries(spec.components.securitySchemes).map(
          ([name, scheme]) => [
            name,
            scheme.type === "http"
              ? { ...scheme, scheme: scheme.scheme.toLowerCase() }
              : scheme,
          ],
        ),
      ),
    },
  };
};

let built: Document | undefined;
export const openApiDocument = (): Document =>
  (built ??= postHogShape(OpenApi.fromApi(OpenHawkApi)));

const mediaType = (request: HttpServerRequest.HttpServerRequest): string => {
  const format = new URL(request.originalUrl).searchParams.get("format");
  if (format === "json") {
    return "application/vnd.oai.openapi+json; charset=utf-8";
  }
  return (request.headers["accept"] ?? "").includes("application/json")
    ? "application/json; charset=utf-8"
    : "application/vnd.oai.openapi; charset=utf-8";
};

export const openApiAnswer = ({
  request,
}: {
  readonly request: HttpServerRequest.HttpServerRequest;
}) =>
  Effect.sync(() =>
    HttpServerResponse.text(
      JSON.stringify(
        {
          ...openApiDocument(),
          servers: [{ url: new URL(request.originalUrl).origin }],
        },
        flatIntegerEnum,
      ),
      { contentType: mediaType(request) },
    ),
  );
