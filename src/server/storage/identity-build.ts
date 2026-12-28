import { Data, Effect, Function } from "effect";
import { ByteWriter } from "hyparquet-writer";
import {
  icebergAppend,
  icebergCreateTable,
  restCatalogCreateNamespace,
  restCatalogLoadTable,
} from "icebird";

import type { Resolver } from "../../cloud/lake/iceberg.ts";
import { bucketResolver, keyOf } from "../../cloud/lake/iceberg.ts";
import type { LakeBucket } from "../../cloud/lake/lake.ts";
import type { RestCatalog } from "./identity-build-gc.ts";
import { dropBuildFiles } from "./identity-build-gc.ts";
import type {
  BuildWriter,
  IdentityBuildFailed,
  IdentityBuildRow,
} from "./identity-build-rows.ts";
import {
  IDENTITY_BUILD_SCHEMA,
  IDENTITY_TABLE,
  attempt,
} from "./identity-build-rows.ts";

export type {
  BuildWriter,
  CollectResult,
  IdentityBuildRow,
} from "./identity-build-rows.ts";
export {
  BATCH_LIMIT,
  BUILD_CHUNK_ROWS,
  IDENTITY_BUILD_RELATION,
  IDENTITY_BUILD_TABLE,
  IDENTITY_NAMESPACE,
  IdentityBuildFailed,
  MAX_BATCHES,
  PENDING_TIMEOUT_MS,
  PROOF_FAILURE,
  STATE_PAGE,
  aliasRows,
  buildKey,
  buildProbe,
  probeMatches,
  rowBytes,
  sentinelRow,
} from "./identity-build-rows.ts";

const INSTANT = /^(?<head>\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\.(?<micros>\d{6})Z$/u;

export const micros = (instant: string): bigint => {
  const match = INSTANT.exec(instant);
  if (match?.groups === undefined) {
    throw new Error("Invalid instant");
  }
  return (
    BigInt(Date.parse(`${match.groups["head"] ?? ""}Z`)) * 1000n +
    BigInt(match.groups["micros"] ?? "0")
  );
};

const icebergRecord = (row: IdentityBuildRow) => ({
  project_id: BigInt(row.project_id),
  build_id: row.build_id,
  batch: row.batch,
  distinct_id: row.distinct_id,
  person_key: row.person_key,
  received_after:
    row.received_after === null ? null : micros(row.received_after),
  received_through:
    row.received_through === null ? null : micros(row.received_through),
  cutoff_received_at:
    row.cutoff_received_at === null ? null : micros(row.cutoff_received_at),
  checksum: BigInt(row.checksum),
});

type IcebergSchema = NonNullable<
  Parameters<typeof icebergCreateTable>[0]["schema"]
>;
const createSchema = (): IcebergSchema => {
  const schema = structuredClone(IDENTITY_BUILD_SCHEMA);
  return { ...schema, fields: [...schema.fields] };
};

const isMissingTable = (cause: unknown) =>
  cause instanceof Error && /\b404\b|NoSuchTable/u.test(cause.message);

const isAlreadyExists = (cause: unknown) =>
  cause instanceof Error && /\b409\b|AlreadyExists/u.test(cause.message);
const orExisting = (effect: Effect.Effect<unknown, IdentityBuildFailed>) =>
  effect.pipe(
    Effect.asVoid,
    Effect.catch((error) =>
      isAlreadyExists(error.cause) ? Effect.void : Effect.fail(error),
    ),
  );

const ensureIdentityTable = (catalog: RestCatalog) => {
  const create = orExisting(
    attempt(() =>
      restCatalogCreateNamespace(catalog, {
        namespace: IDENTITY_TABLE.namespace,
      }),
    ),
  ).pipe(
    Effect.andThen(
      orExisting(
        attempt(() =>
          icebergCreateTable({
            catalog,
            ...IDENTITY_TABLE,
            schema: createSchema(),
            partitionSpec: { "spec-id": 0, fields: [] },
          }),
        ),
      ),
    ),
  );
  return attempt(() => restCatalogLoadTable(catalog, IDENTITY_TABLE)).pipe(
    Effect.asVoid,
    Effect.catch((error) =>
      isMissingTable(error.cause) ? create : Effect.fail(error),
    ),
  );
};

const icebergBuildWriter = (
  catalog: RestCatalog,
  resolver: Resolver,
): BuildWriter => ({
  append: (rows) =>
    attempt(() =>
      icebergAppend({
        catalog,
        ...IDENTITY_TABLE,
        resolver,
        records: rows.map((row) => icebergRecord(row)),
      }),
    ).pipe(Effect.asVoid),
  collect: (keys) => dropBuildFiles(catalog, resolver, keys),
});

export interface WritableBucket extends LakeBucket {
  readonly put: (key: string, value: Uint8Array) => Promise<unknown>;
}

export class ObjectOutsideIdentityTable extends Data.TaggedError(
  "ObjectOutsideIdentityTable",
)<{ readonly message: string }> {
  public override readonly name = "Error";
}

// R2 permissions are bucket-wide, so this check fences identity writes.
export const writableResolver = (
  bucket: WritableBucket,
  bucketName: string,
  within?: string,
): Resolver => ({
  ...bucketResolver(bucket, bucketName),
  writer: (path: string) => {
    if (
      within !== undefined &&
      !path.startsWith(`${within.replace(/\/+$/u, "")}/`)
    ) {
      throw new ObjectOutsideIdentityTable({
        message: `The identity publisher writes only under its table's location, not ${path}`,
      });
    }
    const writer = new ByteWriter();
    return Object.assign(writer, {
      finish: () =>
        bucket
          .put(keyOf(bucketName, path), writer.getBytes())
          .then(Function.constVoid),
    });
  },
});

export const openBuildWriter = (
  catalog: RestCatalog,
  resolverWithin: (location: string) => Resolver,
) =>
  Effect.gen(function* open() {
    yield* ensureIdentityTable(catalog);
    const { metadata } = yield* attempt(() =>
      restCatalogLoadTable(catalog, IDENTITY_TABLE),
    );
    return icebergBuildWriter(catalog, resolverWithin(metadata.location));
  });
