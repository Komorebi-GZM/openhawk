import { Effect } from "effect";

import type { Sql } from "../../db/pg.ts";
import { distinctIdKey } from "../../persons/person-key.ts";
import { Persons } from "../../persons/persons.ts";
import type { KeyEntry } from "../../persons/persons.ts";
import { uuid5, uuid5WebCrypto } from "../lib/uuid5.ts";

export const PERSON_UUIDV5_NAMESPACE = "932979b4-65c3-4424-8467-0b66ec27bc22";

export const personName = (
  projectId: number,
  root: string,
  generation: number,
): string => {
  if (
    !Number.isSafeInteger(projectId) ||
    !Number.isSafeInteger(generation) ||
    generation < 0 ||
    root.includes("\u0000")
  ) {
    throw new Error("Invalid person identity");
  }
  return generation === 0
    ? `${projectId}:${root}`
    : `${projectId}:${root}\u0000${generation}`;
};

export const personUuid = (
  projectId: number,
  root: string,
  generation: number,
) => uuid5(PERSON_UUIDV5_NAMESPACE, personName(projectId, root, generation));

export const personUuidWebCrypto = (
  projectId: number,
  root: string,
  generation: number,
) =>
  uuid5WebCrypto(
    PERSON_UUIDV5_NAMESPACE,
    personName(projectId, root, generation),
  );

export const personKey = (sql: Sql) => sql`
  case when p.root_generation = 0 then 'd:' || p.root_distinct_id
    else p.id::text end`;

export const aliasKeys = (
  sql: Sql,
  projectId: number,
  ids?: readonly string[],
) => sql`
  select d.distinct_id, ${personKey(sql)} as key
  from ${
    ids === undefined
      ? sql`person_distinct_ids d`
      : sql`(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb) as id) i
    cross join lateral (
      select project_id, distinct_id, person_id from person_distinct_ids
      where project_id = ${projectId} and distinct_id = i.id offset 0
    ) d`
  }
  cross join lateral (
    select id, project_id, root_distinct_id, root_generation from persons
    where id = d.person_id offset 0
  ) p
  where p.project_id = d.project_id and d.project_id = ${projectId}
`;

interface RetiredKey {
  readonly through: string;
  readonly key: string;
}

export interface PersonKeyEntry {
  readonly distinctId: string;
  readonly key: string;
  readonly retired: readonly RetiredKey[];
}

const micros = (iso: string): string => {
  const at = new Date(iso.endsWith("Z") ? iso : `${iso}Z`);
  if (Number.isNaN(at.getTime())) {
    throw new Error("Invalid instant");
  }
  const fraction = (
    /\.(?<digits>\d+)/u.exec(iso)?.groups?.["digits"] ?? ""
  ).padEnd(6, "0");
  return `${at.toISOString().slice(0, 19)}.${fraction.slice(0, 6)}Z`;
};

export const receivedBy = (receivedAt: string, through: string): boolean =>
  micros(receivedAt) <= micros(through);

export const PERSON_KEY_LIMIT = 2000;

export const retiredJson = (
  sql: Sql,
) => sql`(select jsonb_agg(jsonb_build_object(
    'through', to_char(u.through at time zone 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'key', u.key) order by u.position)
  from unnest(e.retired_through, e.retired_keys)
    with ordinality as u(through, key, position))`;

const ownKey = (projectId: number, distinctId: string, generation: number) =>
  generation > 0
    ? personUuidWebCrypto(projectId, distinctId, generation)
    : Effect.succeed(distinctIdKey(distinctId));

export const entryOf = (projectId: number, row: KeyEntry) =>
  Effect.gen(function* resolveEntry() {
    const { generation } = row;
    const retired: RetiredKey[] = [];
    for (const [index, interval] of (row.retired ?? []).entries()) {
      retired.push({
        through: interval.through,
        key: interval.key ?? (yield* ownKey(projectId, row.distinctId, index)),
      });
    }
    const entry: PersonKeyEntry = {
      distinctId: row.distinctId,
      key: row.key ?? (yield* ownKey(projectId, row.distinctId, generation)),
      retired: retired.toSorted((left, right) =>
        micros(left.through) < micros(right.through) ? -1 : 1,
      ),
    };
    return entry;
  });

export const personKeyEntries = (projectId: number) =>
  Effect.gen(function* loadEntries() {
    const rows = yield* (yield* Persons)
      .keyEntries(projectId, PERSON_KEY_LIMIT + 1)
      .pipe(Effect.catchTag("ScanUnfinished", () => Effect.succeed(null)));
    if (rows === null || rows.length > PERSON_KEY_LIMIT) {
      return null;
    }
    const entries: PersonKeyEntry[] = [];
    for (const row of rows) {
      entries.push(yield* entryOf(projectId, row));
    }
    return entries.toSorted((left, right) => {
      if (left.distinctId < right.distinctId) {
        return -1;
      }
      return left.distinctId > right.distinctId ? 1 : 0;
    });
  });
