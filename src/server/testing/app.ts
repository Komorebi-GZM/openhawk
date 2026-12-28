import type { Scope, Tracer } from "effect";
import {
  Clock,
  ConfigProvider,
  Context,
  Effect,
  Layer,
  Option,
  Result,
} from "effect";
import type { Headers, HttpMethod, HttpServerRequest } from "effect/http";
import {
  HttpBody,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
  HttpEffect,
  HttpRouter,
} from "effect/http";

import {
  databaseLayer,
  postgresDatabase,
  requestPgLayer,
} from "../../db/database.ts";
import type { DatabaseLayer } from "../../db/database.ts";
import { basinEventQuery } from "../../stacks/cloudflare/event-query.ts";
import type { Member, Members } from "../api/members.ts";
import { MembersUnavailable } from "../api/members.ts";
import type { RequestResources } from "../app.ts";
import { APP_OPTIONS, AppRoutes, requestContext } from "../app.ts";
import { SqlDeadlineMs, SqlTracing } from "../hawkql/config.ts";
import { QueryCache, freshQueryCache } from "../hawkql/execute.ts";
import { KeepAlive } from "../http/request-services.ts";
import { EventSink } from "../ingest/event-sink.ts";
import { EventQuery } from "../storage/event-query.ts";
import { WakeFold } from "../storage/fold-runner.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import { bucketSymbolStore } from "../storage/symbol-store.ts";
import { declaredAnswer } from "./api-responses.ts";
import { memoryBucket } from "./memory-bucket.ts";
import { projectedSink } from "./projected-stream.ts";
import { freshTokens } from "./token-cache.ts";
import { listed } from "./users.ts";

const discardingEventSink = EventSink.of({ write: () => Effect.void });

export const unreachableDatabase = postgresDatabase(
  requestPgLayer("postgres://openhawk@127.0.0.1:1/openhawk"),
);

const membersOf = (
  members: readonly Member[] | "unavailable",
): Members["Service"] => ({
  member: (userId) =>
    members === "unavailable"
      ? Effect.fail(new MembersUnavailable({ cause: "members unavailable" }))
      : Effect.succeed(
          Option.fromUndefinedOr(
            members.find((member) => member.id === userId),
          ),
        ),
  count:
    members === "unavailable"
      ? Effect.fail(new MembersUnavailable({ cause: "members unavailable" }))
      : Effect.succeed(members.length),
});

const refusing: HttpClient.HttpClient = HttpClient.make((request) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request,
        description: "this test doesn't expect a request upstream",
      }),
    }),
  ),
);

export interface TestResources {
  readonly sink: RequestResources["sink"];
  readonly database: DatabaseLayer | undefined;
  readonly tokens: RequestResources["tokens"];
  readonly replays: RequestResources["replays"];
  readonly symbols: RequestResources["symbols"];
  readonly env: Readonly<Record<string, string>>;
  readonly deadlineMs: number;
  readonly user: RequestResources["user"];
  readonly members: readonly Member[] | "unavailable";
  readonly upstream: HttpClient.HttpClient;
  readonly queryCache: ReturnType<typeof freshQueryCache>;
  readonly clock: Clock.Clock;
  readonly wakeFold: Context.Service.Shape<typeof WakeFold>;
  readonly keepAlive: Context.Service.Shape<typeof KeepAlive>;
  readonly tracing: Tracer.Tracer;
}

export class TestApp extends Context.Service<
  TestApp,
  {
    readonly answer: (
      request: Request,
      resources: Partial<TestResources>,
    ) => Effect.Effect<Response>;
  }
>()("openhawk/testing/TestApp") {}

const servicesFor = (
  resources: Partial<TestResources>,
  eventQuery: EventQuery["Service"],
) => {
  const replays = resources.replays ?? bucketReplayStore(memoryBucket());
  const symbols = resources.symbols ?? bucketSymbolStore(memoryBucket());
  const database =
    resources.database === undefined
      ? databaseLayer({})
      : Result.succeed(resources.database);
  const tokens = resources.tokens ?? freshTokens();
  return requestContext({
    sink:
      resources.sink ??
      Result.match(database, {
        onFailure: () => discardingEventSink,
        onSuccess: (pg) => projectedSink(pg, replays, symbols),
      }),
    database,
    tokens,
    eventQuery,
    replays,
    symbols,
    config: ConfigProvider.fromUnknown(resources.env ?? {}),
    user: resources.user ?? null,
    members: membersOf(resources.members ?? [listed("fixture-owner")]),
  }).pipe(
    Context.add(HttpClient.HttpClient, resources.upstream ?? refusing),
    Context.addOrOmit(
      SqlDeadlineMs,
      Option.fromUndefinedOr(resources.deadlineMs),
    ),
    Context.add(QueryCache, resources.queryCache ?? freshQueryCache()),
    Context.addOrOmit(WakeFold, Option.fromUndefinedOr(resources.wakeFold)),
    Context.addOrOmit(KeepAlive, Option.fromUndefinedOr(resources.keepAlive)),
    Context.addOrOmit(Clock.Clock, Option.fromUndefinedOr(resources.clock)),
    Context.add(SqlTracing, Option.fromUndefinedOr(resources.tracing)),
  );
};

export const testApp = Layer.effect(
  TestApp,
  Effect.gen(function* build() {
    const handler = yield* HttpRouter.toHttpEffect(AppRoutes).pipe(
      Effect.provideService(HttpRouter.RouterConfig, APP_OPTIONS.routerConfig),
      Effect.provideServiceEffect(Layer.CurrentMemoMap, Layer.makeMemoMap),
    );
    return TestApp.of({
      answer: (request, resources) =>
        Effect.flatMap(Effect.context(), (context) =>
          Effect.promise(() =>
            HttpEffect.toWebHandlerWith<
              never,
              HttpServerRequest.HttpServerRequest | Scope.Scope
            >(Context.omit(Layer.CurrentMemoMap)(context))(
              Effect.provide(
                handler,
                servicesFor(
                  resources,
                  Option.getOrElse(Context.getOption(context, EventQuery), () =>
                    basinEventQuery(Option.none()),
                  ),
                ),
              ),
            )(request),
          ),
        ),
    });
  }),
);

const serveWith = (
  app: TestApp["Service"],
  request: Request,
  resources: Partial<TestResources>,
): Effect.Effect<Response> =>
  Effect.tap(app.answer(request, resources), (response) =>
    Effect.orDie(declaredAnswer(request, response)),
  );

export const serve = (
  request: Request,
  resources: Partial<TestResources> = {},
): Effect.Effect<Response, never, TestApp> =>
  Effect.flatMap(TestApp, (app) => serveWith(app, request, resources));

export const ORIGIN = "https://openhawk.test";

export interface Sent {
  readonly method?: HttpMethod.HttpMethod;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: BodyInit;
}

export interface Answer {
  readonly status: number;
  readonly headers: Headers.Headers;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly text: string;
  readonly body: unknown;
}

const isJson = (headers: Headers.Headers): boolean =>
  /^application\/(?:[\w.+-]+\+)?json\b/u.test(headers["content-type"] ?? "");

const bodyOf = (headers: Headers.Headers, text: string): unknown => {
  if (text === "" || !isJson(headers)) {
    return text === "" ? null : text;
  }
  const parsed: unknown = JSON.parse(text);
  return parsed;
};

const byteLength = (body: unknown): number | undefined => {
  if (typeof body === "string") {
    return new TextEncoder().encode(body).byteLength;
  }
  return ArrayBuffer.isView(body) || body instanceof ArrayBuffer
    ? body.byteLength
    : undefined;
};

const onTheWire = (request: Request, body: unknown): Request => {
  const length = byteLength(body);
  if (length !== undefined) {
    request.headers.set("content-length", String(length));
  }
  return request;
};

const sending = (
  app: TestApp["Service"],
  sent: Sent,
  resources: Partial<TestResources>,
): HttpClient.HttpClient =>
  HttpClient.make((request, url, signal) =>
    serveWith(
      app,
      onTheWire(
        new Request(url, {
          method: request.method,
          headers: request.headers,
          ...(sent.body === undefined ? {} : { body: sent.body }),
          signal,
        }),
        sent.body,
      ),
      resources,
    ).pipe(
      Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
    ),
  );

export const call = (
  path: string,
  sent: Sent = {},
  resources: Partial<TestResources> = {},
): Effect.Effect<Answer, never, TestApp> =>
  Effect.gen(function* exchange() {
    const client = sending(yield* TestApp, sent, resources);
    const response = yield* client.execute(
      HttpClientRequest.make(sent.method ?? "GET")(`${ORIGIN}${path}`).pipe(
        HttpClientRequest.setBody(
          sent.body === undefined ? HttpBody.empty : HttpBody.raw(sent.body),
        ),
        HttpClientRequest.setHeaders(sent.headers ?? {}),
      ),
    );
    const bytes = new Uint8Array(yield* response.arrayBuffer);
    const text = new TextDecoder().decode(bytes);
    return {
      status: response.status,
      headers: response.headers,
      bytes,
      text,
      body: bodyOf(response.headers, text),
    };
  }).pipe(
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.orDie,
  );
