import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import type { TableMetadata } from "../../cloud/lake/iceberg.ts";
import { r2EventTables } from "../../stacks/cloudflare/event-tables.ts";
import {
  localIdentityCatalog,
  resetIdentityBuilds,
  visibleBuildRows,
} from "../testing/identity-build.ts";
import { BUCKET, location } from "../testing/identity-catalog-http.ts";
import type { EventTablesUnderTest } from "./event-tables.contract.ts";
import { eventTablesContract } from "./event-tables.contract.ts";

const EVENTS: TableMetadata = {
  "format-version": 2,
  "table-uuid": "3f1c0a52-5c3f-4d1e-9a51-2f0f6c7e8b90",
  location: `s3://${BUCKET}/__r2_data_catalog/openhawk/events_v1`,
  "last-sequence-number": 0,
  "last-updated-ms": 0,
  "last-column-id": 0,
  "current-schema-id": 0,
  schemas: [{ type: "struct", "schema-id": 0, fields: [] }],
  "default-spec-id": 0,
  "partition-specs": [{ "spec-id": 0, fields: [] }],
  "last-partition-id": 999,
  "sort-orders": [{ "order-id": 0, fields: [] }],
  "default-sort-order-id": 0,
  "current-snapshot-id": 2,
  snapshots: [
    {
      "snapshot-id": 1,
      "sequence-number": 1,
      "timestamp-ms": 1000,
      "manifest-list": `s3://${BUCKET}/__r2_data_catalog/openhawk/events_v1/metadata/snap-1.avro`,
      summary: { operation: "append" },
    },
    {
      "snapshot-id": 2,
      "parent-snapshot-id": 1,
      "sequence-number": 2,
      "timestamp-ms": 2000,
      "manifest-list": `s3://${BUCKET}/__r2_data_catalog/openhawk/events_v1/metadata/snap-2.avro`,
      summary: { operation: "append" },
    },
  ],
};

const KEY = "__r2_data_catalog/openhawk/events_v1/data/part-000.parquet";
const BYTES = Uint8Array.from({ length: 64 }, (_value, index) => 255 - index);

const opened = (events: () => TableMetadata | undefined) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      resetIdentityBuilds();
      const catalog = localIdentityCatalog({ events });
      catalog.install();
      await catalog.bucket.put(KEY, BYTES);
      return catalog;
    }),
    (catalog) =>
      Effect.sync(() => {
        catalog.uninstall();
      }),
  );

const r2Catalog: EventTablesUnderTest = {
  open: Effect.gen(function* () {
    let events: TableMetadata | undefined = EVENTS;
    let relocatedAt = 0;
    const catalog = yield* opened(() => events);
    const { lake } = catalog;
    const { put: _put, ...readOnly } = catalog.bucket;
    return {
      tables: r2EventTables(lake),
      wrongToken: r2EventTables({ ...lake, token: "wrong-token" }),
      readOnly: r2EventTables({ ...lake, bucket: readOnly }),
      events: EVENTS,
      file: { path: `s3://${BUCKET}/${KEY}`, bytes: BYTES },
      outside: `s3://elsewhere/${KEY}`,
      published: Effect.sync(() => [...visibleBuildRows]),
      conflictNext: Effect.sync(() => {
        catalog.state.conflictNext += 1;
      }),
      conflicts: Effect.sync(() => catalog.state.conflicts),
      dropEvents: Effect.sync(() => {
        events = undefined;
      }),
      relocateBuilds: Effect.sync(() => {
        relocatedAt = catalog.state.puts.length;
        catalog.relocate(`s3://${BUCKET}/elsewhere`);
      }),
      writesOutside: Effect.sync(() =>
        catalog.state.puts
          .slice(relocatedAt)
          .filter((path) => !path.startsWith(`${location}/`)),
      ),
    };
  }),
};

describe("the R2 Data Catalog layer", () => {
  it.effect("connects to the lake's warehouse", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const catalog = yield* opened(() => EVENTS);
        yield* r2EventTables(catalog.lake).events;
        yield* Effect.orDie(r2EventTables(catalog.lake).identityBuilds);
        expect([...catalog.state.warehouses]).toEqual([
          catalog.lake.catalog.warehouse,
        ]);
      }),
    ),
  );
});

describe.each([["the R2 Data Catalog and an R2 bucket (stand-in)", r2Catalog]])(
  "EventTables on %s",
  (_name, under) => {
    eventTablesContract(under);
  },
);
