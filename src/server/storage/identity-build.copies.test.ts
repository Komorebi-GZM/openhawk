import { expect, it } from "@effect/vitest";

import { LAKE_EVENTS } from "../../cloud/lake/lake.ts";
import {
  BUILD,
  instantAt,
  loaded,
  pinOf,
  policy,
} from "../testing/identity-build-db-states.ts";
import { scopedEvents } from "./basin-reader.ts";
import { aliasRows, sentinelRow } from "./identity-build.ts";
import type { AliasState } from "./identity-log.ts";

const at = (tick: number) => instantAt(tick, 0);
const read = (event?: string) =>
  `SELECT uuid, event, distinct_id, person_key FROM events${event === undefined ? "" : ` WHERE event = '${event}'`} ORDER BY uuid, event`;

it("keeps one copy of each event for the right person, with merged, unmerged and deleted people", () => {
  const cutoff = instantAt(20, 0);
  const base = [
    { distinctId: "merged", key: "person" },
    { distinctId: "alias", key: "person" },
  ].map((entry) => ({
    distinctId: entry.distinctId,
    cutoff: null,
    entry: { ...entry, retired: [] },
  }));
  const deleted = { distinctId: "deleted", cutoff, entry: null };
  const states: AliasState[] = [...base, deleted];
  const sent = [
    ["twice", "e", "merged", 1],
    ["twice", "e", "merged", 2],
    ["two ids", "e", "alias", 1],
    ["two ids", "e", "merged", 2],
    ["two names", "e", "merged", 1],
    ["two names", "f", "alias", 2],
    ["unmerged", "e", "unmerged", 1],
    ["gone", "e", "deleted", 1],
    ["after", "e", "deleted", 30],
    ["copied", "e", "deleted", 1],
    ["copied", "e", "merged", 2],
    ["copied", "f", "merged", 2],
  ] as const;
  const expected = [
    ["after", "e", "deleted", "d:deleted"],
    ["copied", "f", "merged", "person"],
    ["twice", "e", "merged", "person"],
    ["two ids", "e", "alias", "person"],
    ["two names", "e", "merged", "person"],
    ["two names", "f", "alias", "person"],
    ["unmerged", "e", "unmerged", "d:unmerged"],
  ];
  const lake = loaded(
    [],
    [
      ...states.flatMap((state) => aliasRows(1, BUILD, 0, state, false)),
      sentinelRow(1, BUILD, 0),
    ],
  );
  try {
    const insert = lake.db.prepare(
      `INSERT INTO ${LAKE_EVENTS} (project_id, uuid, event, distinct_id, properties, timestamp, received_at, kind, request_index) VALUES (1, ?, ?, ?, '{}', ?, ?, 'event', 0)`,
    );
    for (const [uuid, event, distinctId, tick] of sent) {
      insert.run(uuid, event, distinctId, at(0), at(tick));
    }
    const rowsOf = (query: string) =>
      lake
        .query(
          scopedEvents(1, [policy], query, {
            personKeys: [],
            build: { ...pinOf(lake, 0), hasErasures: true },
          }),
        )
        .map((row) => [
          row["uuid"],
          row["event"],
          row["distinct_id"],
          row["person_key"],
        ]);
    expect(rowsOf(read())).toEqual(expected);
    for (const event of ["e", "f"]) {
      expect(rowsOf(read(event))).toEqual(
        expected.filter((row) => row[1] === event),
      );
    }
  } finally {
    lake.close();
  }
});
