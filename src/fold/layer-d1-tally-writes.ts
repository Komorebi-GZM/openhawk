import { sql } from "drizzle-orm";

import { newTypes } from "../property-types/layer-d1-new-types.ts";
import type { ProjectFold } from "./layer-d1-project-rows.ts";
import { rowsOf } from "./layer-d1-project-rows.ts";
import { perList } from "./layer-d1-statements.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

const present = <Item>(item: Item | null): readonly Item[] =>
  item === null ? [] : [item];

export const tallyStatements = (folds: readonly ProjectFold[]) => [
  ...perList(
    rowsOf(
      folds,
      (writes) => writes.issues,
      (row, projectId) => [
        projectId,
        row.fingerprint,
        row.name,
        row.description,
        row.severity,
        row.firstSeen,
        row.lastSeen,
        row.occurrences,
      ],
    ),
    (list) => [
      sql`insert into error_issues (project_id, fingerprint, name, description,
          severity, first_seen, last_seen, occurrences)
        select j.value ->> 0, j.value ->> 1, j.value ->> 2, j.value ->> 3,
          j.value ->> 4, j.value ->> 5, j.value ->> 6, j.value ->> 7
        from json_each(${list}) j where true
        on conflict (project_id, fingerprint) do update set
          occurrences = error_issues.occurrences + excluded.occurrences,
          first_seen = min(error_issues.first_seen, excluded.first_seen),
          last_seen = max(error_issues.last_seen, excluded.last_seen),
          status = iif(error_issues.status = 'resolved', 'active', error_issues.status),
          resolved_at = iif(error_issues.status = 'resolved', null, error_issues.resolved_at),
          resolved_until = iif(error_issues.status = 'resolved', null, error_issues.resolved_until)`,
    ],
  ),
  ...perList(
    folds.flatMap(({ projectId, writes: { symbols } }) =>
      (symbols?.refs ?? []).map((ref) => [
        projectId,
        ref,
        symbols?.usedAt,
        new Date(Date.parse(symbols?.usedAt ?? "") - DAY_MS).toISOString(),
      ]),
    ),
    (list) => [
      sql`update error_tracking_symbol_sets set last_used = u.used_at
        from (select j.value ->> 0 as project_id, j.value ->> 1 as ref,
            j.value ->> 2 as used_at, j.value ->> 3 as stale_before
          from json_each(${list}) j) u
        where error_tracking_symbol_sets.project_id = u.project_id
          and error_tracking_symbol_sets.ref = u.ref
          and (last_used is null or last_used < u.stale_before)`,
    ],
  ),
  ...perList(
    rowsOf(
      folds,
      (writes) => writes.counts,
      (row, projectId) => [projectId, row.hour, row.event, row.count],
    ),
    (list) => [
      sql`insert into event_counts (project_id, hour, event, count)
        select j.value ->> 0, j.value ->> 1, j.value ->> 2, j.value ->> 3
        from json_each(${list}) j where true
        on conflict (project_id, hour, event) do update
          set count = event_counts.count + excluded.count`,
    ],
  ),
];

export const arrivalStatements = (folds: readonly ProjectFold[]) =>
  perList(
    rowsOf(
      folds,
      (writes) => present(writes.firstArrival),
      (first, projectId) => [projectId, first],
    ),
    (list) => [
      sql`insert into project_arrivals (project_id, events_first_at)
        select j.value ->> 0, j.value ->> 1
        from json_each(${list}) j where true
        on conflict (project_id) do update
          set events_first_at = excluded.events_first_at
          where excluded.events_first_at < project_arrivals.events_first_at`,
    ],
  );

export const propertyTypeStatements = (folds: readonly ProjectFold[]) =>
  perList(
    rowsOf(
      folds,
      (writes) => writes.propertyTypes,
      (row, projectId) => [projectId, row.name, row.type, row.receivedAt],
    ),
    newTypes,
  );
