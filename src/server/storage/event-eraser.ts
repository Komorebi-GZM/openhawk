import { Cause, ConfigProvider, Effect, Layer } from "effect";

import { databaseLayer } from "../../db/database.ts";
import type { DatabaseEnv } from "../../db/database.ts";
import type { EraseStep } from "./erase-events.ts";
import { eraseEvents } from "./erase-events.ts";
import { endsInTime } from "./single-run.ts";

export type EraseReply = EraseStep | "busy" | "failed";

export const eraseWithDatabase = (env: DatabaseEnv) =>
  Effect.flatMap(Effect.fromResult(databaseLayer(env)), (database) =>
    Effect.scoped(
      Effect.flatMap(Layer.build(database), (services) =>
        Effect.provideContext(eraseEvents(), services),
      ),
    ),
  ).pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown(env),
    ),
    endsInTime,
    Effect.catchCause((cause) =>
      Effect.as(
        Effect.logError("deleted events not erased, the next run tries again", {
          error: Cause.pretty(cause),
        }),
        "failed" as const,
      ),
    ),
  );
