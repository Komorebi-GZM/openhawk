import { afterEach, describe, expect, it, layer } from "@effect/vitest";
import { Effect } from "effect";

import { LAKE_EVENTS } from "../../cloud/lake/lake.ts";
import { R2_SQL } from "../hawkql/engines/r2-sql.ts";
import { keptSource } from "../hawkql/scope-printer.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { standInLake } from "../testing/identity-build.ts";
import { scopedEvents } from "./basin-reader.ts";
import { foldPageOf } from "./fold-page.ts";
import {
  PERSONLESS_DROPPED_EVENTS,
  rowDroppedWhenPersonless,
} from "./personless-drop.ts";
import type { StreamRecord } from "./stream-record.ts";

const at = "2026-12-07T12:00:00.000Z";
const row = (
  index: number,
  event: string,
  properties: string,
  overrides: Partial<StreamRecord> = {},
): StreamRecord => ({
  project_id: 1,
  kind: "event",
  uuid: `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`,
  event,
  distinct_id: `actor${index}`,
  properties,
  timestamp: at,
  received_at: at,
  request_index: index,
  session_id: null,
  ...overrides,
});

// posthog-foss e7c70865 normalize-process-person-flag-step.ts:9
const PERSON_ONLY = [
  "$identify",
  "$create_alias",
  "$merge_dangerously",
  "$groupidentify",
];
const NAMES = [
  "$identify",
  "$create_alias",
  "$merge_dangerously",
  "$groupidentify",
  "$set",
  "visit",
];
const BAGS = [
  "{}",
  '{"$process_person_profile":false}',
  '{"$process_person_profile":true}',
  '{"$process_person_profile":"false"}',
  '{"$process_person_profile":"true"}',
  '{"$process_person_profile":0}',
  '{"$process_person_profile":null}',
  '{"$anon_distinct_id":"a","$process_person_profile":false,"$set":{"x":1}}',
  '{"nested":{"$process_person_profile":false}}',
  "[false]",
  "not json",
];
const matrix = NAMES.flatMap((name, nameIndex) =>
  BAGS.map((bag, bagIndex) => row(nameIndex * 100 + bagIndex + 1, name, bag)),
);

describe("personless drop rule", () => {
  it("drops PostHog's four person-only events, and only for a boolean false", () => {
    expect([...PERSONLESS_DROPPED_EVENTS]).toEqual(PERSON_ONLY);
    for (const name of PERSON_ONLY) {
      expect(
        rowDroppedWhenPersonless(name, '{"$process_person_profile":false}'),
      ).toBe(true);
      for (const value of ["true", '"false"', "0", "null"]) {
        expect(
          rowDroppedWhenPersonless(
            name,
            `{"$process_person_profile":${value}}`,
          ),
        ).toBe(false);
      }
      expect(rowDroppedWhenPersonless(name, "{}")).toBe(false);
    }
    for (const name of ["$set", "visit", "$pageview"]) {
      expect(
        rowDroppedWhenPersonless(name, '{"$process_person_profile":false}'),
      ).toBe(false);
    }
    expect(rowDroppedWhenPersonless("$identify", "not json")).toBe(false);
    for (const json of [
      '[{"$process_person_profile":false}]',
      '"$process_person_profile"',
    ]) {
      expect(rowDroppedWhenPersonless("$identify", json)).toBe(false);
    }
  });

  const lakes: ReturnType<typeof standInLake>[] = [];
  afterEach(() => {
    for (const lake of lakes.splice(0)) {
      lake.close();
    }
  });
  const loaded = (rows: readonly StreamRecord[]) => {
    const lake = standInLake();
    lakes.push(lake);
    const insert = lake.db.prepare(
      `INSERT INTO ${LAKE_EVENTS} (project_id, uuid, event, distinct_id, properties, timestamp, received_at, session_id, fingerprint, kind, request_index) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    );
    for (const item of rows) {
      insert.run(
        item.project_id,
        item.uuid,
        item.event,
        item.distinct_id,
        item.properties,
        item.timestamp,
        item.received_at,
        item.session_id,
        item.fingerprint ?? null,
        item.kind,
        item.request_index,
      );
    }
    return lake;
  };

  it("a lake read keeps exactly the rows the fold keeps", () => {
    const lake = loaded(matrix);
    const kept = lake
      .query(`SELECT uuid FROM ${keptSource(R2_SQL, "uuid", "project_id = 1")}`)
      .map((item) => String(item["uuid"]))
      .toSorted();
    const expected = matrix
      .filter((item) => !rowDroppedWhenPersonless(item.event, item.properties))
      .map((item) => item.uuid)
      .toSorted();
    expect(kept).toEqual(expected);
    expect(matrix.length - kept.length).toBe(8);
  });

  it("scoped reads hide a personless $identify before ranking, so a later copy without the flag shows", () => {
    const visit = row(1, "visit", '{"$process_person_profile":false}', {
      distinct_id: "pi-anon",
    });
    const identify = row(
      2,
      "$identify",
      '{"$process_person_profile":false,"$anon_distinct_id":"pi-anon","$set":{"name":"Nobody"}}',
      { distinct_id: "pi-user" },
    );
    const control = row(3, "$identify", '{"$anon_distinct_id":"x"}');
    const retry = {
      ...identify,
      properties: '{"$anon_distinct_id":"pi-anon"}',
      received_at: "2026-12-07T12:00:01.000Z",
    };
    const lake = loaded([visit, identify, control, retry]);
    const policy = {
      floor: "2026-01-01T00:00:00.000000Z",
      days: 3650,
      expired: null,
      incarnation: "v1",
      distinct_id: null,
      cutoff: null,
    };
    const sql = scopedEvents(
      1,
      [policy],
      "SELECT uuid, event FROM events ORDER BY uuid",
    );
    expect(lake.query(sql)).toEqual([
      { uuid: visit.uuid, event: "visit" },
      { uuid: identify.uuid, event: "$identify" },
      { uuid: control.uuid, event: "$identify" },
    ]);
    expect(
      lake.query(
        scopedEvents(
          1,
          [policy],
          `SELECT properties FROM events WHERE uuid = '${identify.uuid}'`,
        ),
      ),
    ).toEqual([{ properties: retry.properties }]);
  });
});

layer(WebCryptoLayer)("fold input", (effectTest) => {
  effectTest.effect(
    "leaves personless person-only events out of the page before dedupe",
    () =>
      Effect.gen(function* () {
        const visit = row(1, "visit", '{"$process_person_profile":false}');
        const identify = row(
          2,
          "$identify",
          '{"$process_person_profile":false,"$anon_distinct_id":"pi-anon"}',
        );
        const alias = row(
          3,
          "$create_alias",
          '{"$process_person_profile":false,"alias":"x"}',
        );
        const merge = row(4, "$identify", '{"$anon_distinct_id":"pi-anon"}');
        const copy = { ...identify, properties: '{"$anon_distinct_id":"y"}' };
        const input: unknown = yield* foldPageOf(
          null,
          {
            next: { table: "t", parent: "1", child: null, offset: 0 },
            rows: [visit, identify, alias, merge, copy],
          },
          1,
        );
        expect(input).toMatchObject({
          projects: [
            {
              captured: [
                { uuid: visit.uuid, event: "visit" },
                {
                  uuid: merge.uuid,
                  event: "$identify",
                  merge_source: "pi-anon",
                },
                { uuid: identify.uuid, event: "$identify", merge_source: "y" },
              ],
            },
          ],
        });
        expect(input).not.toHaveProperty([
          "projects",
          0,
          "captured",
          0,
          "merge_source",
        ]);
      }),
  );
});
