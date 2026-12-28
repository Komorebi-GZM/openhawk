import { expect } from "@effect/vitest";
import { Effect, Option } from "effect";

import { ApiKeys } from "../api-keys/api-keys.ts";
import {
  call,
  onEachDatabase,
  portableSql,
} from "../server/testing/databases.ts";
import { hashedKey } from "../server/testing/keys.ts";
import { addProject } from "../server/testing/projects.ts";
import { ORG_ID } from "../server/testing/users.ts";
import { Groups } from "./groups.ts";
import type { GroupPage } from "./groups.ts";

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

const DAY = "2026-12-01T00:00:00";

const seedGroups = (
  groups: Readonly<Record<string, unknown>>,
  { project = 1, index = 0 } = {},
) =>
  Effect.forEach(Object.entries(groups), ([key, properties], at) =>
    portableSql(`insert into groups
      (project_id, group_type_index, group_key, group_properties, created_at)
      values (${project}, ${index}, ${literal(key)},
        ${literal(JSON.stringify(properties))},
        '${DAY}.${String(at).padStart(3, "0")}Z')`),
  );

const seedType = (index: number, name: string) =>
  portableSql(`insert into group_type_mappings
    (project_id, group_type_index, group_type, created_at)
    values (1, ${index}, ${literal(name)},
      '${DAY}.120Z')`);

const listed = (page: Partial<GroupPage>) =>
  Effect.gen(function* () {
    const groups = yield* Groups;
    const rows = yield* groups.page({
      projectId: 1,
      typeIndex: 0,
      keyPart: "",
      search: "",
      cursor: null,
      limit: 101,
      ...page,
    });
    return rows.map((row) => row.groupKey);
  });

const KEY = "phx_groups_key";

const get = (path: string) =>
  Effect.map(
    call(
      `/api/projects/1/${path}`,
      { headers: { authorization: `Bearer ${KEY}` } },
      {},
    ),
    ({ status, body }) => ({ status, body }),
  );

onEachDatabase("Groups", (it) => {
  it.effect("lists a project's group types by index", () =>
    Effect.gen(function* () {
      const groups = yield* Groups;
      yield* addProject("phc_a");
      yield* seedType(3, "company");
      yield* seedType(0, "équipe");
      expect(yield* groups.types(1)).toMatchObject([
        { groupType: "équipe", groupTypeIndex: 0 },
        { groupType: "company", groupTypeIndex: 3 },
      ]);
      expect(yield* groups.types(2)).toEqual([]);
      yield* portableSql(`insert into group_type_reassignments
        (project_id, group_type_index, from_type, to_type, reassigned_at)
        values (1, 1, 'b', 'c', '${DAY}.250Z'), (1, 0, 'a', 'b', '${DAY}.120Z')`);
      expect(yield* groups.reassignments(1)).toEqual([
        { index: 0, from: "a", to: "b", at: `${DAY}.120000Z` },
        { index: 1, from: "b", to: "c", at: `${DAY}.250000Z` },
      ]);
      expect(yield* groups.reassignments(2)).toEqual([]);
    }),
  );

  it.effect("reads one group by its exact key, properties unchanged", () =>
    Effect.gen(function* () {
      const groups = yield* Groups;
      yield* addProject("phc_a");
      const properties = { name: "Acmé", seats: 1.5, tags: [null, true, {}] };
      yield* seedGroups({ first: {}, Acme: properties });
      const group = { projectId: 1, typeIndex: 0, key: "Acme" };
      expect(yield* groups.get(group)).toMatchObject({
        value: {
          groupTypeIndex: 0,
          groupKey: "Acme",
          groupProperties: properties,
          createdAtUs: `${Date.parse(`${DAY}Z`) + 1}000`,
        },
      });
      for (const other of [
        { key: "acme" },
        { typeIndex: 1 },
        { projectId: 2 },
      ]) {
        expect(yield* groups.get({ ...group, ...other })).toEqual(
          Option.none(),
        );
      }
    }),
  );

  it.effect("searches properties as text, and whole keys, in any case", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* seedGroups({
        "acme.test": { name: "ÉCOLE Łódź", seats: 12 },
        big: { size: 1e21, zeta: 1, name: null },
        nested: { plan: { tier: ["Gold", false] }, note: 'say "hi"\n100%' },
        under_score: { name: "x_y" },
        ÉCOLE: {},
      });
      const cases = [
        ["école", ["ÉCOLE", "acme.test"]],
        ["ACME.TEST", ["acme.test"]],
        ["acme", []],
        ["seats", ["acme.test"]],
        ['"seats": 12', ["acme.test"]],
        ['"seats":12', []],
        ["1000000000000000000000", ["big"]],
        ["1e+21", []],
        ['"name": null, "size"', ["big"]],
        ['["gold", FALSE]', ["nested"]],
        [String.raw`say \"HI\"\n100%`, ["nested"]],
        ["x_y", ["under_score"]],
        ["n_t", []],
        ["100%", ["nested"]],
        ["a".repeat(80), []],
      ] as const;
      for (const [search, keys] of cases) {
        expect(yield* listed({ search }), search).toEqual(keys);
      }
      yield* portableSql(String.raw`insert into groups
        (project_id, group_type_index, group_key, group_properties, created_at)
        values (1, 0, 'escaped', '{"name": "\u0041cme"}', '2026-12-01T00:00:00.500Z')`);
      expect(yield* listed({ search: "acme" })).toEqual(["escaped"]);
      expect(yield* listed({ keyPart: "R_S" })).toEqual(["under_score"]);
      expect(yield* listed({ keyPart: "École" })).toEqual(["ÉCOLE"]);
      expect(yield* listed({ keyPart: "e", search: "gold" })).toEqual([
        "nested",
      ]);
      expect(yield* listed({ typeIndex: 1 })).toEqual([]);
    }),
  );

  it.effect("continues after a cursor, newest first and ties by key", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* seedGroups({ old: {}, same: {}, new: {} });
      yield* portableSql(`insert into groups
        (project_id, group_type_index, group_key, created_at)
        values (1, 0, 'Same', '${DAY}.001Z'), (1, 0, 'samé', '${DAY}.001Z')`);
      const micros = (Date.parse(`${DAY}Z`) + 1) * 1000;
      const after = (at: number, key: string) =>
        listed({ cursor: { micros: at, key } });
      expect(yield* listed({ limit: 4 })).toEqual([
        "new",
        "samé",
        "same",
        "Same",
      ]);
      expect(yield* after(micros, "same")).toEqual(["Same", "old"]);
      expect(yield* after(micros + 1, "")).toEqual([
        "samé",
        "same",
        "Same",
        "old",
      ]);
      expect(yield* after(micros - 1, "zzz")).toEqual(["old"]);
      expect(yield* after(1, "zzz")).toEqual([]);
      expect(yield* after(Number.MAX_SAFE_INTEGER, "")).toHaveLength(5);
    }),
  );

  it.effect("finds a match behind more rows than one read returns", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* seedGroups({ target: { name: "Ω" } });
      yield* portableSql(
        `insert into groups
        (project_id, group_type_index, group_key, created_at)
        with recursive numbers(at) as (select 1
          union all select at + 1 from numbers where at < 1200)
        select 1, 0, 'bulk-' || at, '2026-12-02T00:00:00.000Z' from numbers`,
      );
      expect(yield* listed({ search: "ω" })).toEqual(["target"]);
    }),
  );

  it.effect("answers the group endpoints", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* (yield* ApiKeys).create({
        label: "groups",
        description: null,
        scopes: ["group:read"],
        scopedTeams: [],
        scopedOrganizations: [],
        ownerId: "fixture-owner",
        ownerEmail: null,
        orgId: ORG_ID,
        orgName: null,
        secretHash: yield* hashedKey(KEY),
        maskValue: "phx_...key",
      });
      yield* seedType(0, "company");
      yield* seedGroups({ acme: { name: "Acme" } });
      expect(yield* get("groups_types/")).toMatchObject({
        status: 200,
        body: [{ group_type: "company", created_at: `${DAY}.120000Z` }],
      });
      expect(yield* get("groups/?group_type_index=0&search=acme")).toEqual({
        status: 200,
        body: {
          next: null,
          previous: null,
          results: [
            {
              group_type_index: 0,
              group_key: "acme",
              group_properties: { name: "Acme" },
              created_at: `${DAY}Z`,
            },
          ],
        },
      });
      expect(
        (yield* get("groups/find/?group_type_index=0&group_key=no")).status,
      ).toBe(404);
    }),
  );
});
