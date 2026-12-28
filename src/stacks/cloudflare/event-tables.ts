import { Effect } from "effect";
import { restCatalogConnect, restCatalogLoadTable } from "icebird";

import { bucketResolver, tableError } from "../../cloud/lake/iceberg.ts";
import type { LakeBucket, LakeResources } from "../../cloud/lake/lake.ts";
import { LAKE_NAMESPACE, LAKE_TABLE } from "../../cloud/lake/lake.ts";
import type {
  EventTables,
  LakeTable,
} from "../../server/storage/event-tables.ts";
import { attempt } from "../../server/storage/identity-build-rows.ts";
import type { WritableBucket } from "../../server/storage/identity-build.ts";
import {
  IdentityBuildFailed,
  openBuildWriter,
  writableResolver,
} from "../../server/storage/identity-build.ts";

export const hasMethod = (value: unknown, name: string) =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, name) === "function";

export const canPut = (bucket: LakeBucket): bucket is WritableBucket =>
  hasMethod(bucket, "put");

export const connect = (lake: LakeResources) => () =>
  restCatalogConnect({
    url: lake.catalog.catalogUri,
    warehouse: lake.catalog.warehouse,
    requestInit: {
      headers: { authorization: `Bearer ${lake.token}` },
    },
  });

const eventsTable = (lake: LakeResources) =>
  Effect.gen(function* open() {
    const catalog = yield* Effect.tryPromise({
      try: connect(lake),
      catch: tableError("couldn't reach the catalog"),
    });
    const where = { namespace: LAKE_NAMESPACE, table: LAKE_TABLE };
    const table: LakeTable = {
      resolver: bucketResolver(lake.bucket, lake.catalog.bucket),
      load: Effect.tryPromise({
        try: () => restCatalogLoadTable(catalog, where),
        catch: tableError("couldn't load the events table"),
      }).pipe(Effect.map((loaded) => loaded.metadata)),
    };
    return table;
  });

const identityBuilds = (lake: LakeResources) =>
  Effect.suspend(() => {
    const { bucket } = lake;
    if (!canPut(bucket)) {
      return Effect.fail(
        new IdentityBuildFailed({
          cause: new Error("The lake bucket binding can't write objects"),
        }),
      );
    }
    return Effect.flatMap(attempt(connect(lake)), (catalog) =>
      openBuildWriter(catalog, (location) =>
        writableResolver(bucket, lake.catalog.bucket, location),
      ),
    );
  });

export const r2EventTables = (lake: LakeResources): EventTables["Service"] => ({
  events: eventsTable(lake),
  identityBuilds: identityBuilds(lake),
});
