import { expect, layer } from "@effect/vitest";
import { Array as Arr, Effect } from "effect";

import {
  MeasuredD1,
  rowsReadBy,
  slowed,
  totalOf,
} from "../server/testing/d1-reads.ts";
import { portableSql } from "../server/testing/databases.ts";
import { addProject } from "../server/testing/projects.ts";
import { Groups } from "./groups.ts";
import type { GroupPage } from "./groups.ts";

const GROUPS = 11_500;
const FIRST: GroupPage = {
  projectId: 1,
  typeIndex: 0,
  keyPart: "",
  search: "",
  cursor: null,
  limit: 100,
};

layer(MeasuredD1, { excludeTestServices: true, timeout: 60_000 })(
  "a D1 project with many groups",
  (it) => {
    it.effect("finds the oldest group without one long read", () =>
      Effect.gen(function* () {
        yield* addProject("phc_a");
        yield* portableSql(`insert into groups (project_id, group_type_index,
          group_key, group_properties, created_at)
          with recursive numbers(n) as (select 1
            union all select n + 1 from numbers where n < ${GROUPS})
          select 1, 0, 'g-' || n, json_object('name', 'Shop ' || n),
            strftime('%Y-%m-%dT%H:%M:%fZ', '2026-12-01', n || ' seconds')
          from numbers`);
        const groups = yield* Groups;
        const oldest = yield* rowsReadBy(
          slowed(groups.page({ ...FIRST, keyPart: "g-1", limit: GROUPS }), 300),
        );
        expect(oldest.value.at(-1)?.groupKey).toBe("g-1");
        expect(totalOf(oldest.read)).toBeGreaterThan(GROUPS);
        expect(Math.max(...oldest.read)).toBeLessThan(GROUPS);
        const nobody = yield* rowsReadBy(
          slowed(groups.page({ ...FIRST, search: "nothing" }), 300),
        );
        expect(nobody.value).toEqual([]);
        expect(Math.max(...nobody.read)).toBeLessThan(GROUPS);
        const listed = yield* rowsReadBy(groups.page(FIRST));
        expect(listed.value.map(({ groupKey }) => groupKey)).toEqual(
          Arr.range(0, 99).map((index) => `g-${GROUPS - index}`),
        );
        expect(totalOf(listed.read)).toBeLessThan(1000);
      }),
    );
  },
);
