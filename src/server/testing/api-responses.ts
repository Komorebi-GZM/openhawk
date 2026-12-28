import { Cause, Data, Effect, Function, Schema } from "effect";
import {
  FindMyWay,
  HttpClientError,
  HttpClientRequest,
  HttpMethod,
  HttpClientResponse,
} from "effect/http";
import { HttpApi, HttpApiClient, HttpApiSchema } from "effect/http-api";
import type { HttpApiGroup } from "effect/http-api";

import { OpenHawkApi } from "../api/definition.ts";
import { pathAsSent, ROUTER_CONFIG } from "../app.ts";

type Groups =
  typeof OpenHawkApi extends HttpApi.HttpApi<string, infer Group>
    ? Group
    : never;
type GroupId = HttpApiGroup.Identifier<Groups>;
type EndpointId = HttpApiGroup.EndpointsWithIdentifier<
  Groups,
  GroupId
>["identifier"];

const isGroup = (name: string): name is GroupId => name in OpenHawkApi.groups;

const isEndpoint = (name: string): name is EndpointId =>
  Object.values(OpenHawkApi.groups).some((group) => name in group.endpoints);

const isPath = (path: string): path is `/${string}` => path.startsWith("/");

const decoderOf = (group: GroupId, endpoint: EndpointId) =>
  HttpApiClient.decodeResponse(OpenHawkApi, { group, endpoint });

interface Declared {
  readonly name: string;
  readonly decode: ReturnType<typeof decoderOf>;
  readonly mediaTypes: ReadonlyMap<number, ReadonlySet<string>>;
}

type ByStatus = ReadonlyMap<number, readonly Schema.Top[]>;

const mediaTypesOf = (...responses: readonly ByStatus[]) =>
  new Map(
    responses.flatMap((byStatus) =>
      [...byStatus].flatMap(([status, schemas]) => {
        const bodies = schemas.filter(
          (schema) => !HttpApiSchema.isNoContent(schema.ast),
        );
        return bodies.length === 0
          ? []
          : [
              [
                status,
                new Set(
                  bodies.map(
                    (schema) =>
                      HttpApiSchema.getResponseEncodingSchema(schema)
                        .contentType,
                  ),
                ),
              ] as const,
            ];
      }),
    ),
  );

const mediaTypeOf = (response: Response) =>
  (response.headers.get("content-type") ?? "")
    .split(";")[0]
    ?.trim()
    .toLowerCase() ?? "";

const ENDPOINTS = FindMyWay.make<Declared>(ROUTER_CONFIG);

HttpApi.reflect(OpenHawkApi, {
  onGroup: Function.constVoid,
  onEndpoint: ({ group, endpoint, successes, errors }) => {
    if (
      isGroup(group.identifier) &&
      isEndpoint(endpoint.identifier) &&
      isPath(endpoint.path)
    ) {
      ENDPOINTS.on(endpoint.method, endpoint.path, {
        name: `${endpoint.method} ${endpoint.path}`,
        decode: decoderOf(group.identifier, endpoint.identifier),
        mediaTypes: mediaTypesOf(successes, errors),
      });
    }
  },
});

class UndeclaredAnswer extends Data.TaggedError("UndeclaredAnswer")<{
  readonly message: string;
}> {}

const isUndeclared = (error: unknown): boolean =>
  Schema.isSchemaError(error) || HttpClientError.isHttpClientError(error);

export const declaredAnswer = (request: Request, response: Response) => {
  const url = new URL(request.url);
  const { method } = request;
  const found = ENDPOINTS.find(
    method.toUpperCase(),
    pathAsSent(`${url.pathname}${url.search}`),
  );
  if (found === undefined || !HttpMethod.isHttpMethod(method)) {
    return Effect.void;
  }
  const declared = found.handler.mediaTypes.get(response.status);
  if (declared !== undefined && !declared.has(mediaTypeOf(response))) {
    return Effect.fail(
      new UndeclaredAnswer({
        message: `${found.handler.name} answered ${response.status} as ${mediaTypeOf(response)}, but definition.ts declares ${[...declared].join(" or ")}`,
      }),
    );
  }
  return found.handler
    .decode(
      HttpClientResponse.fromWeb(
        HttpClientRequest.make(method)(request.url),
        response.clone(),
      ),
    )
    .pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        cause.reasons.some(
          (reason) =>
            Cause.isDieReason(reason) ||
            (Cause.isFailReason(reason) && isUndeclared(reason.error)),
        )
          ? Effect.fail(
              new UndeclaredAnswer({
                message: `${found.handler.name} answered ${response.status}, which its schema in definition.ts doesn't describe: ${Cause.pretty(cause)}`,
              }),
            )
          : Effect.void,
      ),
    );
};
