import { Effect, Layer } from "effect";

import { Sql } from "../../db/pg.ts";
import { FoldStatusPg } from "../../fold/layer-pg-status.ts";
import { FoldPg } from "../../fold/layer-pg.ts";
import {
  clearFoldBlocked as clearBlocked,
  consumeBasin as consume,
  consumeBasinUncounted as consumeUncounted,
  markFoldBlocked as markBlocked,
} from "../storage/basin-consumer.ts";
import { FoldAttempts } from "../storage/fold-attempts.ts";
import { commitPage as commit } from "../storage/page-attempt.ts";
import { memoryAttempts } from "./fold-attempts.ts";

const foldOn = (sql: Effect.Success<typeof Sql>) =>
  Layer.mergeAll(
    FoldPg,
    FoldStatusPg,
    Layer.sync(FoldAttempts, memoryAttempts),
  ).pipe(Layer.provide(Layer.succeed(Sql, sql)));

export const commitPage = (
  sql: Effect.Success<typeof Sql>,
  ...page: Parameters<typeof commit>
) => Effect.provide(commit(...page), foldOn(sql), { local: true });

export const markFoldBlocked = (
  sql: Effect.Success<typeof Sql>,
  error: string,
) => Effect.provide(markBlocked(error), foldOn(sql), { local: true });

export const clearFoldBlocked = (sql: Effect.Success<typeof Sql>) =>
  Effect.provide(clearBlocked, foldOn(sql), { local: true });

export const consumeBasin = (sql: Effect.Success<typeof Sql>) =>
  Effect.provide(consume(), foldOn(sql), { local: true });

export const consumeBasinUncounted = (sql: Effect.Success<typeof Sql>) =>
  Effect.provide(consumeUncounted(), foldOn(sql), { local: true });
