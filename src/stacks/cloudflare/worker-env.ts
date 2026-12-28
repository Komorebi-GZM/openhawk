import * as CloudflareTracer from "@effect/platform-cloudflare/CloudflareTracer";
import type { GatewayCallFor, ToolContext } from "@every-app/sdk/server";
import { listMembers } from "@every-app/sdk/server";
import { ConfigProvider, Context, Effect, Option } from "effect";
import parserWasm from "libpg-query/wasm/libpg-query.wasm";

import { databaseLayer } from "../../db/database.ts";
import {
  Members,
  MembersUnavailable,
  requestMembers,
} from "../../server/api/members.ts";
import { SqlParserWasm, SqlTracing } from "../../server/hawkql/config.ts";
import { Database, KeepAlive } from "../../server/http/request-services.ts";
import {
  makeTokenCache,
  TOKEN_CACHE_LIMITS,
  TokenCache,
} from "../../server/ingest/token-authority.ts";
import { EventQuery } from "../../server/storage/event-query.ts";
import { ReplayStore } from "../../server/storage/replay-store.ts";
import { blobStores } from "./blobs.ts";

export const PARSER_WASM = Option.some(parserWasm);

export const SQL_TRACER = Option.some(CloudflareTracer.make());

export const membersFor = (env: Env, target: GatewayCallFor) =>
  requestMembers(
    Effect.tryPromise({
      try: () => listMembers({ env, for: target }),
      catch: (cause) => new MembersUnavailable({ cause }),
    }).pipe(Effect.map((listing) => listing.members)),
  );

export const isolateTokens = Effect.runSync(makeTokenCache(TOKEN_CACHE_LIMITS));

export type EventQueryFor = (env: Env) => EventQuery["Service"];

export const toolResources =
  (members: (env: Env) => Members["Service"], eventQuery: EventQueryFor) =>
  ({ env, ctx }: Pick<ToolContext, "ctx" | "env">) =>
    Context.make(Database, databaseLayer(env)).pipe(
      Context.add(TokenCache, isolateTokens),
      Context.add(EventQuery, eventQuery(env)),
      Context.add(ReplayStore, blobStores(env).replays),
      Context.add(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown(env),
      ),
      Context.add(Members, members(env)),
      Context.add(SqlParserWasm, PARSER_WASM),
      Context.add(SqlTracing, SQL_TRACER),
      Context.add(KeepAlive, (work) => {
        ctx.waitUntil(work);
      }),
    );
