import type {
  StandardSchemaWithJSON,
  ToolContext,
  ToolDefinition,
  ToolRisk,
} from "@every-app/sdk/server";
import { ToolError } from "@every-app/sdk/server";
import { Cause, Context, Data, Effect, Layer, Result, Schema } from "effect";
import type { Config } from "effect";
import type { SchemaError } from "effect/Schema";
import type { SqlError } from "effect/sql/SqlError";

import type { ParserUnavailable } from "../../cloud/sql/check-query.ts";
import type { DatabaseModules } from "../../db/database.ts";
import { Projects } from "../../projects/projects.ts";
import type { ProjectRecord } from "../../projects/projects.ts";
import type { Caller } from "../api/auth.ts";
import { projectFor, sessionCaller } from "../api/auth.ts";
import { ApiError } from "../api/errors.ts";
import { linkBase } from "../api/pagination.ts";
import { ANY_PROJECT } from "../api/project-list.ts";
import { findProject } from "../api/projects.ts";
import { timezoneOf } from "../api/relative-dates.ts";
import type { HawkQLInternalError } from "../hawkql/errors.ts";
import { Database } from "../http/request-services.ts";
import { logServerError, serverErrorOf } from "../http/server-errors.ts";
import type { TokenCache } from "../ingest/token-authority.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import type { EventQuery } from "../storage/event-query.ts";
import type { ReplayStore } from "../storage/replay-store.ts";
import type { Fields, Received, ToolInput } from "./input.ts";
import { refusedKeys, toolInput, withIgnoredKeys } from "./input.ts";

type ToolServices = Database | EventQuery | ReplayStore | TokenCache;

export type ToolResources = (
  context: ToolContext,
) => Context.Context<ToolServices>;

export type ToolRequirements =
  | ToolServices
  | DatabaseModules
  | Layer.Success<typeof WebCryptoLayer>;

export class Refused extends Data.TaggedError("Refused")<{
  readonly message: string;
}> {}

type Lookup = ApiError | SchemaError | SqlError;

export type ToolFailure =
  | Refused
  | Lookup
  | HawkQLInternalError
  | Cause.NoSuchElementError
  | Config.ConfigError
  | ParserUnavailable;

const notFound = () => new Refused({ message: "Project not found." });

// https://github.com/every-app/every-app/blob/2ccaca0e42d2d099e09ec50a8b9e41e631754fa0/packages/toolbus/src/execute.ts#L71
const MAX_RESULT_BYTES = 1024 * 1024 - 16 * 1024;

const ProjectFields = {
  project_id: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThan(0)).annotate({
      description:
        "The project's ID, from projects_get. Leave it out only when you can open exactly one project.",
    }),
  ),
};

const ProjectArgs = Schema.Struct(ProjectFields);

const refusedAsNotFound = <Value, Requirements>(
  effect: Effect.Effect<Value, Lookup, Requirements>,
): Effect.Effect<Value, ToolFailure, Requirements> =>
  Effect.catchTag(effect, "ApiError", (error) =>
    Effect.fail(
      error.status === 403 || error.status === 404 ? notFound() : error,
    ),
  );

const memberOnly = (caller: Caller) =>
  caller.role === null ? Effect.fail(notFound()) : Effect.void;

const openProject = (
  caller: Caller,
  requested: number | undefined,
  argument: "id" | "project_id",
) =>
  Effect.gen(function* openOneProject() {
    yield* memberOnly(caller);
    if (requested !== undefined) {
      return yield* refusedAsNotFound(projectFor(caller, String(requested)));
    }
    const open = yield* (yield* Projects).page({
      ...ANY_PROJECT,
      limit: 2,
      offset: 0,
    });
    const only = open.length === 1 ? open[0] : undefined;
    if (only === undefined) {
      return yield* new Refused({
        message:
          open.length === 0
            ? "There are no projects yet."
            : `There is more than one project: pass ${argument}. projects_get lists them.`,
      });
    }
    return {
      projectId: only.id,
      timezone: timezoneOf(only.settings["timezone"]),
    };
  });

export const openProjectRow = (
  caller: Caller,
  requested: number | undefined,
  argument: "id" | "project_id",
) =>
  Effect.flatMap(openProject(caller, requested, argument), ({ projectId }) =>
    refusedAsNotFound(findProject(caller, String(projectId))),
  );

const resultBytes = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(JSON.stringify(value))).byteLength;

const tooLarge = () =>
  new Refused({
    message:
      "The result is larger than a tool may return (1 MiB). Ask for fewer results: a smaller limit or narrower filters.",
  });

const unsupported = (name: string, why = "") =>
  new Refused({
    message: `OpenHawk doesn't support ${name} yet${why}. Leave it out.`,
  });

const toToolError = ({ request, callId }: ToolContext) =>
  Effect.catchCause((cause: Cause.Cause<unknown>) => {
    const failure = Cause.squash(cause);
    if (failure instanceof Refused) {
      return Effect.die(new ToolError(failure.message));
    }
    const answered = failure instanceof ApiError ? failure : undefined;
    const status = answered?.status ?? 500;
    const shown = Effect.die(
      new ToolError(
        answered?.detail ?? `Internal error in OpenHawk (ref ${callId})`,
      ),
    );
    return status >= 500
      ? Effect.andThen(
          logServerError(
            serverErrorOf({
              method: request.method,
              route: "tool",
              status,
              cause,
            }),
          ),
          shown,
        )
      : shown;
  });

const disconnected = (signal: AbortSignal) =>
  Effect.callback<never, Refused>((resume) => {
    const stop = () => {
      resume(Effect.fail(new Refused({ message: "The client disconnected." })));
    };
    if (signal.aborted) {
      stop();
      return Effect.void;
    }
    signal.addEventListener("abort", stop, { once: true });
    return Effect.sync(() => {
      signal.removeEventListener("abort", stop);
    });
  });

const whileConnected =
  ({ request }: ToolContext) =>
  <Value, Failure, Requirements>(
    read: Effect.Effect<Value, Failure, Requirements>,
  ) =>
    Effect.raceFirst(read, disconnected(request.signal));

export const origin = (context: ToolContext): string =>
  new URL(context.request.url).origin;

export const linkTo = (
  context: ToolContext,
  project: number,
  path: string,
  params: Readonly<Record<string, string | number | undefined>> = {},
) => linkBase(origin(context), `/api/projects/${project}/${path}`, params);

export const pageUrl = (
  context: ToolContext,
  project: number,
  path = "",
): string => `${origin(context)}/project/${project}${path}`;

export interface OrgScope {
  readonly caller: Caller;
  readonly context: ToolContext;
}

export interface ProjectScope extends OrgScope {
  readonly id: number;
  readonly timezone: string;
}

export interface ProjectRowScope extends OrgScope {
  readonly row: ProjectRecord;
}

interface Meta {
  readonly title: string;
  readonly description: string;
  readonly risk: ToolRisk;
  readonly destructive?: boolean;
  readonly idempotent?: boolean;
  readonly unsupported?: readonly string[];
  readonly unsupportedEvenFalse?: readonly string[];
}

interface Tool<Input extends Fields, Scope, Value> extends Meta {
  readonly input: Input;
  readonly run: (
    args: Schema.Struct<Input>["Type"],
    scope: Scope,
  ) => Effect.Effect<Value, ToolFailure, ToolRequirements>;
}

const withoutProject = <Args extends object>(args: Args): Args => {
  const rest = { ...args };
  Reflect.deleteProperty(rest, "project_id");
  return rest;
};

export interface AgentTool<Input> extends ToolDefinition<Input> {
  readonly title: string;
  readonly input: StandardSchemaWithJSON<unknown, Input>;
}

export const toolBuilder = (resources: ToolResources) => {
  const call = <Value>(
    context: ToolContext,
    program: (
      caller: Caller,
    ) => Effect.Effect<Value, ToolFailure, ToolRequirements>,
  ) =>
    Effect.suspend(() => {
      const services = resources(context);
      return Effect.gen(function* toolCall() {
        const database = Context.get(services, Database);
        if (Result.isFailure(database)) {
          return yield* new Refused({
            message: "OpenHawk has no database configured.",
          });
        }
        const built = yield* Layer.build(
          Layer.merge(database.success, WebCryptoLayer),
        );
        return yield* Effect.provideContext(
          program(sessionCaller(context.user)),
          built,
        );
      }).pipe(Effect.scoped, Effect.provideContext(services));
    }).pipe(
      Effect.filterOrFail(
        (value) => resultBytes(value) <= MAX_RESULT_BYTES,
        tooLarge,
      ),
      toToolError(context),
    );

  const define = <Input extends ToolInput, Value>(
    meta: Meta,
    input: Input,
    run: (
      args: Input["Type"],
      caller: Caller,
      context: ToolContext,
    ) => Effect.Effect<Value, ToolFailure, ToolRequirements>,
  ): AgentTool<Received<Input["Type"]>> => ({
    title: meta.title,
    description: meta.description,
    risk: meta.risk,
    destructive: meta.destructive ?? false,
    idempotent: meta.idempotent ?? meta.risk === "read",
    openWorld: true,
    input: toolInput(input, meta.unsupported ?? [], meta.unsupportedEvenFalse),
    handler: ({ args, ignored, unsupported: asked }, context) =>
      Effect.runPromise(
        call(context, (caller) => {
          if (asked.length > 0) {
            return Effect.fail(unsupported(asked.join(", ")));
          }
          const refused = refusedKeys(
            input.fields,
            ignored,
            meta.risk === "write",
          );
          if (refused !== undefined) {
            return Effect.fail(new Refused({ message: refused }));
          }
          const answer = run(args, caller, context);
          return Effect.map(
            meta.risk === "read" ? whileConnected(context)(answer) : answer,
            (value) => withIgnoredKeys(value, ignored),
          );
        }),
      ),
  });

  const inProject = <Input extends Fields, Scope, Value>(
    definition: Tool<Input, Scope, Value>,
    open: (
      caller: Caller,
      context: ToolContext,
      requested: number | undefined,
    ) => Effect.Effect<Scope, ToolFailure, ToolRequirements>,
  ) => {
    const isArgs = Schema.is(Schema.Struct(definition.input));
    const isProject = Schema.is(ProjectArgs);
    return define(
      definition,
      Schema.Struct({ ...ProjectFields, ...definition.input }),
      (args, caller, context) =>
        isArgs(args) && isProject(args)
          ? Effect.flatMap(open(caller, context, args.project_id), (scope) =>
              definition.run(withoutProject(args), scope),
            )
          : Effect.die(new Error("A tool's input failed its own schema.")),
    );
  };

  return {
    org: <Input extends Fields, Value>(
      definition: Tool<Input, OrgScope, Value>,
    ) =>
      define(
        definition,
        Schema.Struct(definition.input),
        (args, caller, context) =>
          Effect.andThen(
            memberOnly(caller),
            definition.run(args, { caller, context }),
          ),
      ),
    project: <Input extends Fields, Value>(
      definition: Tool<Input, ProjectScope, Value>,
    ) =>
      inProject(definition, (caller, context, requested) =>
        Effect.map(
          openProject(caller, requested, "project_id"),
          ({ projectId, timezone }) => ({
            caller,
            context,
            id: projectId,
            timezone,
          }),
        ),
      ),
    projectRow: <Input extends Fields, Value>(
      definition: Tool<Input, ProjectRowScope, Value>,
    ) =>
      inProject(definition, (caller, context, requested) =>
        Effect.map(openProjectRow(caller, requested, "project_id"), (row) => ({
          caller,
          context,
          row,
        })),
      ),
  };
};

export type ToolBuilder = ReturnType<typeof toolBuilder>;
