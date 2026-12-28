import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { compiled } from "../hawkql/compile/testing.ts";
import type { ScopeOptions } from "./basin-scope.ts";
import { scopedIn } from "./basin-scope.ts";
import type { OpenEvents } from "./event-query.contract.ts";
import { aliasRows, sentinelRow } from "./identity-build.ts";
import type { StreamRecord } from "./stream-record.ts";

const PROJECT = 1;
const BUILD = "0f8fad5b-d9cb-469f-a165-70867728950e";
const FENCE = {
  floor: "2026-01-01T00:00:00.000000Z",
  expired: null,
  days: 365,
  distinct_id: null,
  cutoff: null,
  incarnation: "1",
};
const ERASED = {
  ...FENCE,
  distinct_id: "erased",
  cutoff: "2026-12-14T00:00:00.000000Z",
};

const event = (
  index: number,
  distinctId: string,
  properties: Readonly<Record<string, unknown>>,
  second = 0,
): StreamRecord => ({
  project_id: PROJECT,
  uuid: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  event: "click",
  distinct_id: distinctId,
  properties: JSON.stringify(properties),
  timestamp: "2026-12-10T12:00:00.000000Z",
  received_at: `2026-12-10T12:00:0${second}.000000Z`,
  session_id: null,
  fingerprint: null,
  kind: "event",
  request_index: 0,
});

const EVENTS = [
  event(1, "ana", {
    x: "text",
    $groups: { organization: "acme" },
  }),
  event(1, "ana", { x: "retried" }, 5),
  event(2, "ben", { x: "" }),
  event(3, "ben", { x: null }),
  event(4, "ben", {}),
  event(5, "ben", { x: 42 }),
  event(6, "ben", {
    x: true,
    $process_person_profile: false,
    $groups: { organization: "acme" },
  }),
  event(7, "ben", { x: { deep: [1, "two"] }, $group_0: "stored" }),
  event(8, "ben", { x: String.raw`it's "quoted" \ é` }),
  event(9, "erased", { x: "gone" }),
];

const person = (distinctId: string) =>
  aliasRows(
    PROJECT,
    BUILD,
    0,
    {
      distinctId,
      cutoff: null,
      entry: { distinctId, key: "person-1", retired: [] },
    },
    false,
  );
const BASE = [
  sentinelRow(PROJECT, BUILD, 0),
  ...person("ana"),
  ...person("ben"),
];
const PIN = {
  id: BUILD,
  batch: 0,
  rows: BASE.length,
  checksum: BASE.reduce((sum, row) => sum + row.checksum, 0),
};

const QUERIES = [
  "select uuid, properties.x, $group_0 from events order by uuid",
  "select uuid, properties.x.deep, isNull(properties.x), properties.x = '' from events order by uuid",
  "select uuid, toInt(properties.x), toFloat(properties.x), JSONHas(properties, 'x'), JSONExtractString(properties, 'x') from events order by uuid",
  "select uuid, JSONExtractInt(properties, 'x'), JSONExtractFloat(properties, 'x') from events order by uuid",
  "select uuid, JSONExtractBool(properties, 'x') from events order by uuid",
  "select uuid, JSONExtractString(properties, '$groups', 'organization') from events order by uuid",
  "select properties.x as x, count(), uniq(person_id) from events group by x order by x",
  "select a.uuid, a.properties.x, b.properties.$group_0 from events a join events b on a.uuid = b.uuid where a.timestamp > toDateTime('2026-12-01') and b.timestamp > toDateTime('2026-12-05') order by a.uuid",
  "select properties.x as x, uuid from events order by x desc, uuid limit 3",
  "select properties.x as x, uuid from events order by x, uuid limit 3 offset 2",
];

export const earlyReadContract = (open: OpenEvents) => {
  describe("reading property values before duplicates go", () => {
    it.effect.each(
      QUERIES.flatMap((text) => [
        { text, path: "inline", options: {} },
        { text, path: "identity build", options: { build: PIN } },
      ]),
    )("$path: $text", ({ text, options }) =>
      Effect.gen(function* () {
        const { query, project } = yield* open(EVENTS, BASE);
        const { sql, range, early, perReference } = compiled(text, {
          engine: query.engine,
          projectId: project,
        });
        expect(early?.values.length).toBeGreaterThan(0);
        const read = (form: ScopeOptions) =>
          query.run(
            scopedIn({ ...query.engine, readsEarly: true })(
              "openhawk_scoped_events",
            )(project, [FENCE, ERASED], sql, {
              personKeys: [],
              range,
              ...options,
              ...form,
            }),
          );
        const late = yield* read({});
        expect(late.rows.length).toBeGreaterThan(0);
        expect((yield* read({ early })).rows).toEqual(late.rows);
        if (perReference !== undefined) {
          expect((yield* read({ early, perReference })).rows).toEqual(
            late.rows,
          );
        }
      }).pipe(Effect.scoped),
    );
  });
};
