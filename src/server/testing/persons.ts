import { Effect } from "effect";

import { dialectSql } from "./databases.ts";

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

export const personId = (pk: number) =>
  `0193f6d2-0000-7000-8000-${String(pk).padStart(12, "0")}`;

interface SeededPerson {
  readonly project?: number;
  readonly properties?: unknown;
  readonly ids?: readonly string[];
  readonly createdAt?: string;
  readonly generation?: number;
}

let aliases = 0;

export const seedPerson = (pk: number, fields: SeededPerson = {}) =>
  Effect.gen(function* () {
    const { project = 1, properties = {}, ids = [`user-${pk}`] } = fields;
    const values = `values (${literal(personId(pk))}, ${pk}, ${project},
      ${literal(JSON.stringify(properties))},
      '${fields.createdAt ?? `2026-12-01T00:00:00.${String(pk).padStart(3, "0")}Z`}',
      ${literal(ids[0] ?? `root-${pk}`)}, ${fields.generation ?? 0})`;
    const into = `insert into persons (id, pk, project_id, properties,
      created_at, root_distinct_id, root_generation)`;
    yield* dialectSql({
      postgres: `${into} overriding system value ${values}`,
      d1: `${into} ${values}`,
    });
    for (const id of ids) {
      aliases += 1;
      const alias = `values (${project}, ${literal(id)}, ${literal(personId(pk))}, ${aliases})`;
      const columns =
        "insert into person_distinct_ids (project_id, distinct_id, person_id, seq)";
      yield* dialectSql({
        postgres: `${columns} overriding system value ${alias}`,
        d1: `${columns} ${alias}`,
      });
    }
  });

export const seedPersons = (first: number, last: number) => {
  const into = `insert into persons (id, pk, project_id, properties,
    created_at, root_distinct_id, root_generation)`;
  const numbers = `with recursive numbers(pk) as (select ${first}
    union all select pk + 1 from numbers where pk < ${last})`;
  const rest = `pk, 1, '{"code": "none"}'`;
  return dialectSql({
    postgres: `${into} overriding system value ${numbers}
      select ('${personId(0).slice(0, 24)}' || lpad(pk::text, 12, '0'))::uuid,
        ${rest}::jsonb, timestamptz '2026-11-01T00:00:00Z' + pk * interval '1 second',
        'bulk-' || pk, 0 from numbers`,
    d1: `${into} ${numbers}
      select '${personId(0).slice(0, 24)}' || printf('%012d', pk), ${rest},
        strftime('%Y-%m-%dT%H:%M:%fZ', '2026-11-01', pk || ' seconds'),
        'bulk-' || pk, 0 from numbers`,
  });
};

interface Retired {
  readonly through: string;
  readonly key: string | null;
}

export const eraseProfile = (
  distinctId: string,
  retired: readonly Retired[],
) => {
  const into = `insert into basin_erasure (project_id, distinct_id,
    profiles_through, profile_generation, retired_through, retired_keys)
    values (1, ${literal(distinctId)}, '${retired.at(-1)?.through}', ${retired.length},`;
  const throughs = retired.map(({ through }) => through);
  const keys = retired.map(({ key }) => key);
  return dialectSql({
    postgres: `${into} array[${throughs.map((at) => literal(at)).join()}]::timestamptz[],
      array[${keys.map((key) => (key === null ? "null" : literal(key))).join()}]::text[])`,
    d1: `${into} ${literal(JSON.stringify(throughs))}, ${literal(JSON.stringify(keys))})`,
  });
};
