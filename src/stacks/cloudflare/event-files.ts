import { Effect, Option, Schedule } from "effect";
import { restCatalogLoadTable } from "icebird";
import { restCatalogUpdateTable } from "icebird/src/catalog/rest.js";

import { keyOf, LakeTableError, tableError } from "../../cloud/lake/iceberg.ts";
import type { LakeBucket, LakeResources } from "../../cloud/lake/lake.ts";
import { LAKE_NAMESPACE, LAKE_TABLE } from "../../cloud/lake/lake.ts";
import { CommitConflict } from "../../server/storage/event-files.ts";
import type {
  EventFiles,
  EventLake,
  StoredFile,
} from "../../server/storage/event-files.ts";
import { writableResolver } from "../../server/storage/identity-build.ts";
import type { WritableBucket } from "../../server/storage/identity-build.ts";
import type { LakeUpkeep } from "../../server/storage/lake-upkeep.ts";
import { connect, hasMethod } from "./event-tables.ts";

interface EditableBucket extends WritableBucket {
  readonly head: (
    key: string,
  ) => Promise<{ readonly size: number; readonly uploaded: Date } | null>;
  readonly delete: (key: string) => Promise<unknown>;
  readonly list: (options: { prefix: string; cursor?: string }) => Promise<
    {
      readonly objects: readonly {
        readonly key: string;
        readonly size: number;
        readonly uploaded: Date;
      }[];
    } & (
      | { readonly truncated: false }
      | { readonly truncated: true; readonly cursor: string }
    )
  >;
  readonly createMultipartUpload: (key: string) => Promise<{
    uploadPart: (part: number, bytes: Uint8Array) => Promise<UploadedPart>;
    complete: (parts: UploadedPart[]) => Promise<unknown>;
    abort: () => Promise<void>;
  }>;
}

interface UploadedPart {
  partNumber: number;
  etag: string;
}

const canEdit = (bucket: LakeBucket): bucket is EditableBucket =>
  ["head", "put", "delete", "list", "createMultipartUpload"].every((name) =>
    hasMethod(bucket, name),
  );

const RETRY = {
  times: 4,
  schedule: Schedule.exponential("500 millis"),
};

const asked = <Value>(message: string, ask: () => Promise<Value>) =>
  Effect.tryPromise({ try: ask, catch: tableError(message) }).pipe(
    Effect.retry(RETRY),
  );

const isConflict = (cause: unknown) =>
  cause instanceof Error &&
  /\b409\b|CommitFailed|conflict/iu.test(cause.message);

const EVENTS_TABLE = { namespace: LAKE_NAMESPACE, table: LAKE_TABLE };

const uploadTo = (bucket: EditableBucket, key: string) =>
  Effect.gen(function* () {
    const upload = yield* asked(`couldn't start ${key}`, () =>
      bucket.createMultipartUpload(key),
    );
    const parts: UploadedPart[] = [];
    return {
      part: (bytes: Uint8Array) =>
        asked(`couldn't upload a part of ${key}`, () =>
          upload.uploadPart(parts.length + 1, bytes),
        ).pipe(
          Effect.tap((part) => Effect.sync(() => parts.push(part))),
          Effect.asVoid,
        ),
      complete: Effect.asVoid(
        Effect.tryPromise({
          try: () => upload.complete(parts),
          catch: tableError(`couldn't finish ${key}`),
        }),
      ),
      abort: Effect.ignore(
        Effect.tryPromise({
          try: () => upload.abort(),
          catch: tableError(`couldn't abort ${key}`),
        }),
      ),
    };
  });

const listed = (bucket: EditableBucket, bucketName: string, folder: string) =>
  Effect.gen(function* () {
    const prefix = keyOf(bucketName, folder);
    const files: StoredFile[] = [];
    let cursor: string | undefined;
    do {
      const from = cursor;
      const page = yield* asked(`couldn't list ${folder}`, () =>
        bucket.list({
          prefix,
          ...(from === undefined ? {} : { cursor: from }),
        }),
      );
      for (const { key, size, uploaded } of page.objects) {
        files.push({ path: `s3://${bucketName}/${key}`, size, uploaded });
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor !== undefined);
    return files;
  });

export const r2EventFiles = (
  lake: LakeResources,
  upkeep: LakeUpkeep["Service"],
): EventFiles["Service"] => ({
  open: Effect.gen(function* () {
    const { bucket } = lake;
    const bucketName = lake.catalog.bucket;
    if (!canEdit(bucket)) {
      return yield* new LakeTableError({
        message: "the lake bucket binding can't change files",
      });
    }
    const catalog = yield* Effect.tryPromise({
      try: connect(lake),
      catch: tableError("couldn't reach the catalog"),
    });
    const opened: EventLake = {
      resolver: writableResolver(bucket, bucketName),
      load: Effect.map(
        Effect.tryPromise({
          try: () => restCatalogLoadTable(catalog, EVENTS_TABLE),
          catch: tableError("couldn't load the events table"),
        }),
        ({ metadata }) => metadata,
      ),
      merging: upkeep.read("events").pipe(
        Effect.timeout("5 seconds"),
        Effect.option,
        Effect.map(
          (config) => Option.getOrUndefined(Option.flatten(config))?.compaction,
        ),
      ),
      commit: ({ requirements, updates }) =>
        Effect.asVoid(
          Effect.tryPromise({
            try: () =>
              restCatalogUpdateTable(catalog, {
                ...EVENTS_TABLE,
                requirements,
                updates,
              }),
            catch: (cause) =>
              isConflict(cause)
                ? new CommitConflict({ cause })
                : tableError("couldn't commit the rewrite")(cause),
          }),
        ),
      read: (path, offset, length) =>
        asked(`couldn't read ${path}`, () =>
          bucket
            .get(keyOf(bucketName, path), { range: { offset, length } })
            .then((body) => body?.arrayBuffer()),
        ).pipe(
          Effect.flatMap((bytes) =>
            bytes === undefined
              ? Effect.fail(new LakeTableError({ message: `${path} is gone` }))
              : Effect.succeed(bytes),
          ),
        ),
      upload: (path) => uploadTo(bucket, keyOf(bucketName, path)),
      fileAt: (path) =>
        asked(`couldn't find ${path}`, () =>
          bucket
            .head(keyOf(bucketName, path))
            .then((found) =>
              found === null
                ? undefined
                : { path, size: found.size, uploaded: found.uploaded },
            ),
        ),
      remove: (path) =>
        Effect.asVoid(
          asked(`couldn't remove ${path}`, () =>
            bucket.delete(keyOf(bucketName, path)),
          ),
        ),
      list: (folder) => listed(bucket, bucketName, folder),
    };
    return opened;
  }),
});
