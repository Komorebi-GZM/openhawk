import { Context, Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServerRequest } from "effect/http";

import { authorizeCaller, requireScope } from "./auth.ts";
import { apiFailures } from "./envelope-live.ts";
import {
  AccessScope,
  FurtherScope,
  ProjectAccess,
  ProjectCaller,
} from "./envelope.ts";
import { methodNotAllowed } from "./errors.ts";

const projectCaller = (annotations: Context.Context<never>) =>
  Effect.gen(function* callerOfProject() {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpRouter.params;
    const url = new URL(request.originalUrl);
    const scope = Context.getUnsafe(annotations, AccessScope);
    const access = yield* authorizeCaller(
      request,
      params["project_id"] ?? "",
      typeof scope === "string" ? scope : scope(url),
    );
    const further = Context.getOrUndefined(annotations, FurtherScope)?.(url);
    if (further !== undefined) {
      yield* requireScope(access.caller, further);
    }
    return { ...access, url };
  }).pipe(apiFailures);

export const ProjectAccessLive = Layer.succeed(
  ProjectAccess,
  (answer, { endpoint }) =>
    Effect.provideServiceEffect(
      answer,
      ProjectCaller,
      projectCaller(endpoint.annotations),
    ),
);

export const refusal = (annotations: Context.Context<never>) =>
  Effect.gen(function* refuseMethod() {
    const { method } = yield* HttpServerRequest.HttpServerRequest;
    if (Option.isSome(Context.getOption(annotations, AccessScope))) {
      yield* projectCaller(annotations);
    }
    return yield* methodNotAllowed(method);
  });

export const inProject =
  <Request, Success, Failure, Requirements>(
    handler: (
      request: Request,
      project: ProjectCaller["Service"],
    ) => Effect.Effect<Success, Failure, Requirements>,
  ) =>
  (request: Request) =>
    Effect.flatMap(ProjectCaller, (project) => handler(request, project)).pipe(
      apiFailures,
    );
