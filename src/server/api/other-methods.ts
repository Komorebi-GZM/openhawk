import type { Effect } from "effect";
import { Function } from "effect";
import type { HttpServerResponse } from "effect/http";
import { HttpRouter } from "effect/http";
import type { HttpApiEndpoint } from "effect/http-api";
import { HttpApi } from "effect/http-api";

import { OpenHawkApi } from "./definition.ts";
import { enveloped } from "./envelope-live.ts";
import type { RequestServices } from "./envelope.ts";
import { ApiEnvelope } from "./envelope.ts";
import type { ApiError } from "./errors.ts";
import { refusal } from "./project-access.ts";

const METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const;

const isPath = (path: string): path is `/${string}` => path.startsWith("/");

type Answers = Readonly<
  Record<
    string,
    Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      ApiError,
      Effect.Services<ReturnType<typeof refusal>> | RequestServices
    >
  >
>;

export const otherMethods = (refusals: Answers, heads: Answers) => {
  const paths = new Map<
    string,
    { readonly methods: Set<string>; readonly first: HttpApiEndpoint.Top }
  >();
  HttpApi.reflect(OpenHawkApi, {
    onGroup: Function.constVoid,
    onEndpoint: ({ endpoint }) => {
      if (!endpoint.middlewares.has(ApiEnvelope)) {
        return;
      }
      const path = paths.get(endpoint.path) ?? {
        methods: new Set<string>(),
        first: endpoint,
      };
      path.methods.add(endpoint.method);
      paths.set(endpoint.path, path);
    },
  });
  return [...paths].flatMap(([path, { methods, first }]) => {
    if (!isPath(path)) {
      return [];
    }
    const answer = enveloped(first.annotations);
    const refused = answer(
      refusals[first.identifier] ?? refusal(first.annotations),
    );
    const head = heads[first.identifier];
    const undeclared = METHODS.filter((method) => !methods.has(method));
    return undeclared.map((method) =>
      HttpRouter.route(
        method,
        path,
        method === "HEAD" && head !== undefined ? answer(head) : refused,
        { uninterruptible: true },
      ),
    );
  });
};
