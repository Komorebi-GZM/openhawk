import { Effect } from "effect";

import type { Sql } from "../../db/pg.ts";
import type { Position } from "../storage/basin-consumer-source.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { commitPage } from "./commit-page.ts";

export const at = "2026-12-07T12:00:00.000Z";
export const later = "2026-12-07T12:05:00.000Z";

export const position = (index: number): Position => ({
  table: "fold-page",
  parent: String(index),
  child: null,
  offset: 0,
});

export const event = (
  index: number,
  name: string,
  actor: string,
  properties: object = {},
): StreamRecord => ({
  project_id: 1,
  kind: "event",
  uuid: `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`,
  event: name,
  distinct_id: actor,
  properties: JSON.stringify(properties),
  timestamp: at,
  received_at: at,
  request_index: index,
  session_id: null,
});

export const resetFold = (sql: Sql) =>
  Effect.gen(function* reset() {
    yield* sql`truncate basin_cursor,basin_lanes,basin_fold_status,basin_fold_quarantine,basin_erasure,basin_retention,projects restart identity cascade`;
    yield* sql`insert into projects(token,name) values ('phc_test','fold page')`;
  });

export const pages = (sql: Effect.Success<typeof Sql>) => {
  let index = 0;
  return (rows: readonly StreamRecord[]) =>
    Effect.suspend(() => {
      index += 1;
      return commitPage(sql, index === 1 ? null : position(index - 1), {
        next: position(index),
        rows,
      });
    });
};
