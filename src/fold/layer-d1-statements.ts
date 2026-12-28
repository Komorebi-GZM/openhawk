import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type { D1 } from "../db/d1.ts";

export type Batch = D1["Service"]["batch"];

export const partsOf = (cursor: number): number => -cursor;

const MAX_LIST_BYTES = 900_000;
const encoder = new TextEncoder();

export const jsonLists = (
  rows: readonly unknown[],
  maxRows = Number.POSITIVE_INFINITY,
): string[] => {
  const lists: string[] = [];
  let parts: string[] = [];
  let bytes = 0;
  for (const row of rows) {
    const text = JSON.stringify(row);
    const size = encoder.encode(text).byteLength + 1;
    if (
      parts.length > 0 &&
      (bytes + size > MAX_LIST_BYTES || parts.length >= maxRows)
    ) {
      lists.push(`[${parts.join(",")}]`);
      parts = [];
      bytes = 0;
    }
    parts.push(text);
    bytes += size;
  }
  return parts.length === 0 ? lists : [...lists, `[${parts.join(",")}]`];
};

export const perList = (
  rows: readonly unknown[],
  toStatements: (list: string) => readonly SQL[],
): SQL[] => jsonLists(rows).flatMap((list) => toStatements(list));

export const nextIdentitySeq = (project: SQL) => sql`
  coalesce((select s.head from basin_identity_state s
    where s.project_id = ${project}), 0) + 1`;

export const advanceIdentityHeads = (
  projects: readonly number[],
  epochs: 0 | 1,
) => sql`
  insert into basin_identity_state (project_id, head, erasure_epoch)
  select j.value, 1, ${epochs} from json_each(${JSON.stringify(projects)}) j
  where exists (select 1 from basin_identity_outbox o
    where o.project_id = j.value and o.seq = ${nextIdentitySeq(sql`j.value`)})
  on conflict (project_id) do update set
    head = basin_identity_state.head + 1,
    erasure_epoch = basin_identity_state.erasure_epoch + excluded.erasure_epoch`;
