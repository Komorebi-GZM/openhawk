import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { Scope } from "effect";

import type { TableMetadata } from "../../cloud/lake/iceberg.ts";
import { LakeTableError } from "../../cloud/lake/iceberg.ts";
import type { EventTables } from "./event-tables.ts";
import type { IdentityBuildRow } from "./identity-build.ts";
import {
  IdentityBuildFailed,
  aliasRows,
  sentinelRow,
} from "./identity-build.ts";

export interface PublishedRow {
  readonly project_id: number;
  readonly build_id: string;
  readonly batch: number;
  readonly distinct_id: string | null;
  readonly person_key: string | null;
  readonly received_after: string | null;
  readonly received_through: string | null;
  readonly cutoff_received_at: string | null;
  readonly checksum: number;
}

export interface EventTablesUnderTest {
  readonly open: Effect.Effect<
    {
      readonly tables: EventTables["Service"];
      readonly wrongToken: EventTables["Service"];
      readonly readOnly: EventTables["Service"];
      readonly events: TableMetadata;
      readonly file: { readonly path: string; readonly bytes: Uint8Array };
      readonly outside: string;
      readonly published: Effect.Effect<readonly PublishedRow[]>;
      readonly conflictNext: Effect.Effect<void>;
      readonly conflicts: Effect.Effect<number>;
      readonly dropEvents: Effect.Effect<void>;
      readonly relocateBuilds: Effect.Effect<void>;
      readonly writesOutside: Effect.Effect<readonly string[]>;
    },
    never,
    Scope.Scope
  >;
}

const BUILD = "0f8fad5b-d9cb-469f-a165-70867728950e";
const OTHER = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

const CUTOFF = "2026-03-04T05:06:07.123456Z";

const rowsOf = (project: number, build: string): IdentityBuildRow[] => [
  sentinelRow(project, build, 0),
  ...aliasRows(
    project,
    build,
    1,
    {
      distinctId: `user-${String(project)}`,
      cutoff: CUTOFF,
      entry: {
        distinctId: `user-${String(project)}`,
        key: `person-${String(project)}`,
        retired: [],
      },
    },
    false,
  ),
];

const publishedOf = (row: IdentityBuildRow): PublishedRow => ({
  project_id: row.project_id,
  build_id: row.build_id,
  batch: row.batch,
  distinct_id: row.distinct_id,
  person_key: row.person_key,
  received_after: row.received_after,
  received_through: row.received_through,
  cutoff_received_at: row.cutoff_received_at,
  checksum: row.checksum,
});

const sorted = (rows: readonly PublishedRow[]) =>
  rows.toSorted((left, right) =>
    JSON.stringify(left).localeCompare(JSON.stringify(right)),
  );

const expected = (rows: readonly IdentityBuildRow[]) =>
  sorted(rows.map((row) => publishedOf(row)));

const refusal = (reading: () => unknown) =>
  Effect.flip(Effect.tryPromise(() => Promise.resolve().then(reading)));

export const eventTablesContract = (under: EventTablesUnderTest) => {
  const test = (
    name: string,
    body: (
      opened: Effect.Success<EventTablesUnderTest["open"]>,
    ) => Effect.Effect<void, unknown>,
  ) => {
    it.effect(name, () => Effect.scoped(Effect.flatMap(under.open, body)));
  };

  test("loads the events table the catalog holds", ({ tables, events }) =>
    Effect.gen(function* () {
      const table = yield* tables.events;
      const loaded = yield* table.load;
      expect(loaded["table-uuid"]).toBe(events["table-uuid"]);
      expect(loaded["current-snapshot-id"]).toBe(events["current-snapshot-id"]);
      expect(loaded.location).toBe(events.location);
      expect(loaded.snapshots).toEqual(events.snapshots);
    }));

  test("reads a data file's bytes by path, whole and in ranges", ({
    tables,
    file,
  }) =>
    Effect.gen(function* () {
      const table = yield* tables.events;
      const sized = yield* Effect.promise(() =>
        Promise.resolve(
          table.resolver.reader(file.path, file.bytes.byteLength),
        ),
      );
      const unsized = yield* Effect.promise(() =>
        Promise.resolve(table.resolver.reader(file.path)),
      );
      expect(unsized.byteLength).toBe(file.bytes.byteLength);
      const whole = yield* Effect.promise(() =>
        Promise.resolve(unsized.slice(0, unsized.byteLength)),
      );
      const middle = yield* Effect.promise(() =>
        Promise.resolve(sized.slice(3, 11)),
      );
      expect(new Uint8Array(whole)).toEqual(file.bytes);
      expect(new Uint8Array(middle)).toEqual(file.bytes.slice(3, 11));
    }));

  test("refuses a path outside the lake and a file that is gone", ({
    tables,
    file,
    outside,
  }) =>
    Effect.gen(function* () {
      const table = yield* tables.events;
      const refused = yield* refusal(() => table.resolver.reader(outside, 4));
      expect(String(refused.cause)).toContain(outside);
      const gone = `${file.path}.gone`;
      const missing = yield* refusal(() =>
        Promise.resolve(table.resolver.reader(gone, 4)).then((reader) =>
          reader.slice(0, 4),
        ),
      );
      expect(String(missing.cause)).toContain("is gone");
    }));

  test("fails as LakeTableError when the table is missing or the token is wrong", ({
    tables,
    wrongToken,
    dropEvents,
  }) =>
    Effect.gen(function* () {
      yield* dropEvents;
      const missing = yield* Effect.flip(
        Effect.flatMap(tables.events, (table) => table.load),
      );
      const refused = yield* Effect.flip(wrongToken.events);
      expect(missing).toBeInstanceOf(LakeTableError);
      expect(refused).toBeInstanceOf(LakeTableError);
      expect(missing.message).toMatch(/^couldn't load the events table: /u);
      expect(refused.message).toMatch(/^couldn't reach the catalog: /u);
    }));

  test("publishes identity rows so that each appears once", ({
    tables,
    published,
  }) =>
    Effect.gen(function* () {
      const writer = yield* tables.identityBuilds;
      yield* writer.append(rowsOf(7, BUILD));
      yield* writer.append([...rowsOf(8, BUILD), ...rowsOf(7, OTHER)]);
      expect(sorted(yield* published)).toEqual(
        expected([
          ...rowsOf(7, BUILD),
          ...rowsOf(8, BUILD),
          ...rowsOf(7, OTHER),
        ]),
      );
    }));

  test("retries a commit that conflicts and publishes each row once", ({
    tables,
    published,
    conflictNext,
    conflicts,
  }) =>
    Effect.gen(function* () {
      const writer = yield* tables.identityBuilds;
      yield* conflictNext;
      yield* writer.append(rowsOf(7, BUILD));
      expect(yield* conflicts).toBe(1);
      expect(sorted(yield* published)).toEqual(expected(rowsOf(7, BUILD)));
    }));

  test("collecting a build removes exactly that project's build", ({
    tables,
    published,
  }) =>
    Effect.gen(function* () {
      const writer = yield* tables.identityBuilds;
      yield* writer.append(rowsOf(7, BUILD));
      yield* writer.append(rowsOf(8, BUILD));
      yield* writer.append(rowsOf(7, OTHER));
      const result = yield* writer.collect(new Set([`7/${BUILD}`]));
      expect(result.collected).toEqual([`7/${BUILD}`]);
      expect(result.rows).toBe(rowsOf(7, BUILD).length);
      expect(sorted(yield* published)).toEqual(
        expected([...rowsOf(8, BUILD), ...rowsOf(7, OTHER)]),
      );
    }));

  test("writes build files only under the identity table's location", ({
    tables,
    published,
    relocateBuilds,
    writesOutside,
  }) =>
    Effect.gen(function* () {
      const writer = yield* tables.identityBuilds;
      yield* relocateBuilds;
      const failed = yield* Effect.flip(writer.append(rowsOf(7, BUILD)));
      expect(failed).toBeInstanceOf(IdentityBuildFailed);
      expect(yield* writesOutside).toEqual([]);
      expect(yield* published).toEqual([]);
    }));

  test("publishes nothing with a wrong token or a lake it can't write", ({
    wrongToken,
    readOnly,
    published,
  }) =>
    Effect.gen(function* () {
      const failures = yield* Effect.forEach(
        [wrongToken.identityBuilds, readOnly.identityBuilds],
        Effect.flip,
      );
      expect(
        failures.map((failure) => failure instanceof IdentityBuildFailed),
      ).toEqual([true, true]);
      expect(yield* published).toEqual([]);
    }));
};
