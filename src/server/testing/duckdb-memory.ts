import { Effect, Layer } from "effect";

import type { OpenEvents } from "../storage/event-query.contract.ts";
import { EventQuery } from "../storage/event-query.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { duckDbEventQuery } from "./duckdb-event-query.ts";
import { createTables, insertRows } from "./duckdb-tables.ts";
import type { EngineRun } from "./run-on-engine.ts";
import { runOnEngine } from "./run-on-engine.ts";

const TABLES = { events: "events_v1", identityBuilds: "identity_state" };

export const openInMemory: OpenEvents = (records, builds = []) =>
  Layer.build(
    duckDbEventQuery({
      tables: TABLES,
      setup: [...createTables(TABLES), ...insertRows(TABLES, records, builds)],
    }),
  ).pipe(
    Effect.flatMap((context) => Effect.provideContext(EventQuery, context)),
    Effect.map((query) => ({ query, project: 1 })),
    Effect.orDie,
  );

export const runInMemory = (
  text: string,
  records: readonly StreamRecord[],
  options: EngineRun = {},
) => runOnEngine({ open: openInMemory(records) })(text, options);
