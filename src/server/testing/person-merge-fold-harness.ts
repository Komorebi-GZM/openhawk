import { PgClient } from "@effect/sql-pg";
import { expect } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { WebCryptoLayer } from "../lib/crypto.ts";
import type { Page, Position } from "../storage/basin-consumer-source.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { adminLayer } from "./admin-database.ts";
import { commitPage } from "./commit-page.ts";
import { resetFold } from "./fold-pages.ts";

export const databaseLayer = Layer.merge(adminLayer, WebCryptoLayer);

export const commit = (expected: Position | null, page: Page) =>
  Effect.flatMap(PgClient.PgClient, (sql) => commitPage(sql, expected, page));

export const position = (parent: number): Position => ({
  table: "people",
  parent: String(parent),
  child: null,
  offset: 0,
});

let counter = 0;
export const row = (
  event: string,
  distinctId: string,
  timestamp: string,
  properties: Record<string, unknown> = {},
): StreamRecord => {
  counter += 1;
  return {
    project_id: 1,
    uuid: `0193f6d2-7c1e-7000-8000-${String(counter).padStart(12, "0")}`,
    kind: "event",
    event,
    distinct_id: distinctId,
    timestamp,
    received_at: "2026-12-07T12:30:00.000Z",
    properties: JSON.stringify(properties),
    request_index: 0,
    session_id: null,
  };
};

let parent = 0;
export const pages = (...lists: (readonly StreamRecord[])[]) =>
  Effect.gen(function* commitPages() {
    for (const rows of lists) {
      const expected = parent === 0 ? null : position(parent);
      parent += 1;
      expect(yield* commit(expected, { next: position(parent), rows })).toBe(
        true,
      );
    }
  });

export const query = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) =>
    sql.unsafe<Record<string, unknown>>(text),
  );

export const people = query(`
      select array_agg(d.distinct_id order by d.distinct_id) as ids,
        p.properties - '$creator_event_uuid' as properties,
        p.is_identified,
        to_char(p.created_at at time zone 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created_at,
        to_char(p.last_seen_at at time zone 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as last_seen_at
      from persons p join person_distinct_ids d on d.person_id = p.id
      group by p.id order by 1
    `);

export const raw = Effect.gen(function* snapshot() {
  return {
    persons: yield* query(
      "select id::text, properties, is_identified, created_at::text, last_seen_at::text, xmin::text from persons order by id",
    ),
    links: yield* query(
      "select distinct_id, person_id::text from person_distinct_ids order by distinct_id",
    ),
  };
});

export const personOf = (
  list: readonly Record<string, unknown>[],
  id: string,
) =>
  list.find((person) => {
    const ids: unknown = person["ids"];
    return Array.isArray(ids) && ids.includes(id);
  });

export const freshFold = Layer.effectDiscard(
  Effect.gen(function* reset() {
    yield* resetFold(yield* PgClient.PgClient);
    parent = 0;
  }),
);
