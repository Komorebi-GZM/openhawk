import type { DatabaseSync } from "node:sqlite";

import { Effect, Predicate } from "effect";
import { parquetReadObjects } from "hyparquet";
import { icebergManifests } from "icebird";
import { parseIcebergJson } from "icebird/src/json.js";
import { applyUpdates, checkRequirements } from "icebird/src/write/commit.js";

import type { Resolver, TableMetadata } from "../../cloud/lake/iceberg.ts";
import type { LakeResources } from "../../cloud/lake/lake.ts";
import { r2EventTables } from "../../stacks/cloudflare/event-tables.ts";
import type {
  BuildWriter,
  IdentityBuildRow,
  WritableBucket,
} from "../storage/identity-build.ts";
import {
  IDENTITY_BUILD_RELATION,
  IDENTITY_BUILD_TABLE,
  IDENTITY_NAMESPACE,
  writableResolver,
} from "../storage/identity-build.ts";
import {
  BUCKET,
  CATALOG_URL,
  LAKE_TOKEN,
  bodyText,
  catalogConfig,
  createdMetadata,
  eventsTable,
  eventsTablePath,
  failure,
  handlesNamespace,
  isIcebergSchema,
  json,
  location,
  namespaceRequest,
  tablePath,
  tablesPath,
} from "./identity-catalog-http.ts";

export {
  BASIN_OVER_BUDGET,
  BASIN_REFUSED,
  IDENTITY_ATTACH,
  IDENTITY_STATE_DDL,
  INGEST_TS_TRIGGER,
  PROCESS_PERSON_TRIGGER,
  openhawkFail,
  standInCast,
  standInLake,
  standInSql,
  utc6,
} from "./identity-build-sql.ts";

const bucketPath = (key: string) => `s3://${BUCKET}/${key}`;

export type VisibleRow = Omit<IdentityBuildRow, "project_id"> & {
  readonly project_id: number;
};

export const visibleBuildRows: VisibleRow[] = [];

export const insertBuildRows = (
  db: DatabaseSync,
  rows: readonly VisibleRow[],
) => {
  const insert = db.prepare(
    `INSERT INTO ${IDENTITY_BUILD_RELATION} VALUES (?,?,?,?,?,?,?,?,?)`,
  );
  for (const row of rows) {
    insert.run(
      row.project_id,
      row.build_id,
      row.batch,
      row.distinct_id,
      row.person_key,
      row.received_after,
      row.received_through,
      row.cutoff_received_at,
      row.checksum,
    );
  }
};

const microText = (micros: bigint) => {
  const seconds = micros / 1_000_000n;
  const fraction = (micros % 1_000_000n).toString().padStart(6, "0");
  return `${new Date(Number(seconds) * 1000).toISOString().slice(0, 19)}.${fraction}Z`;
};

const textOrNull = (value: unknown) => {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "string") {
    throw new TypeError("Expected text");
  }
  return value;
};

const visibleRow = (object: Record<string, unknown>): VisibleRow => ({
  project_id: Number(object["project_id"]),
  build_id: String(object["build_id"]),
  batch: Number(object["batch"]),
  distinct_id: textOrNull(object["distinct_id"]),
  person_key: textOrNull(object["person_key"]),
  received_after: textOrNull(object["received_after"]),
  received_through: textOrNull(object["received_through"]),
  cutoff_received_at: textOrNull(object["cutoff_received_at"]),
  checksum: Number(object["checksum"]),
});

interface Commit {
  readonly requirements: Parameters<typeof checkRequirements>[1];
  readonly updates: Parameters<typeof applyUpdates>[1];
}
const isCommit = (value: unknown): value is Commit =>
  Predicate.isObject(value) &&
  Array.isArray(value["requirements"]) &&
  Array.isArray(value["updates"]);

export interface LocalCatalogOptions {
  readonly sink?: (rows: readonly VisibleRow[]) => void;
  readonly dropData?: boolean;
  readonly unsink?: (rows: readonly VisibleRow[]) => void;
  readonly events?: () => TableMetadata | undefined;
}

export const localIdentityCatalog = (options: LocalCatalogOptions = {}) => {
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const sink =
    options.sink ??
    ((rows) => {
      visibleBuildRows.push(...rows);
    });
  const without = (list: VisibleRow[], gone: ReadonlySet<VisibleRow>) => {
    const kept = list.filter((row) => !gone.has(row));
    list.length = 0;
    for (const row of kept) {
      list.push(row);
    }
  };
  const unsink =
    options.unsink ??
    ((rows) => {
      without(visibleBuildRows, new Set(rows));
    });
  const rowsOf = new Map<string, VisibleRow[]>();
  let live = new Set<string>();
  let metadata: TableMetadata | undefined;
  let version = 0;
  const held: VisibleRow[] = [];
  const forbidden: string[] = [];
  const puts: string[] = [];
  const state = {
    commits: 0,
    conflicts: 0,
    parquetBytes: 0,
    hold: false,
    held,
    conflictNext: 0,
    droppedFiles: 0,
    droppedRows: 0,
    namespaces: new Set<string>(),
    warehouses: new Set<string | null>(),
    forbidden,
    puts,
  };
  const bucket: WritableBucket = {
    head: (key) => {
      const bytes = files.get(bucketPath(key));
      return Promise.resolve(
        bytes === undefined ? null : { size: bytes.byteLength },
      );
    },
    get: (key, { range }) => {
      const bytes = files.get(bucketPath(key));
      if (bytes === undefined) {
        return Promise.resolve(null);
      }
      const part = bytes.slice(range.offset, range.offset + range.length);
      return Promise.resolve({
        arrayBuffer: () => Promise.resolve(part.buffer),
      });
    },
    put: (key, value) => {
      const path = bucketPath(key);
      const bytes = new Uint8Array(value);
      if (path.endsWith(".parquet")) {
        state.parquetBytes += bytes.byteLength;
      }
      files.set(path, bytes);
      state.puts.push(path);
      return Promise.resolve();
    },
  };
  const resolver: Resolver = writableResolver(bucket, BUCKET);
  const lake: LakeResources = {
    bucket,
    token: LAKE_TOKEN,
    catalog: {
      accountId: "local",
      bucket: BUCKET,
      warehouse: "local_lake",
      catalogUri: CATALOG_URL,
      sqlUrl: "http://identity-sql.invalid/query",
    },
  };
  const describe = () =>
    json({
      "metadata-location": `${location}/metadata/v${String(version)}.metadata.json`,
      metadata,
      config: {},
    });
  const addedRows = async (next: TableMetadata) => {
    const snapshotId = next["current-snapshot-id"];
    const manifests = await icebergManifests({ metadata: next, resolver });
    const rows: VisibleRow[] = [];
    const nextLive = new Set<string>();
    const added: string[] = [];
    for (const manifest of manifests) {
      for (const entry of manifest.entries) {
        if (entry.status !== 2) {
          nextLive.add(entry.data_file.file_path);
        }
        if (
          entry.status === 1 &&
          BigInt(entry.snapshot_id ?? -1) === BigInt(snapshotId ?? -2)
        ) {
          added.push(entry.data_file.file_path);
        }
      }
    }
    const read = await Promise.all(
      added.map(async (path) =>
        parquetReadObjects({
          file: await resolver.reader(path),
          parsers: { timestampFromMicroseconds: microText },
        }),
      ),
    );
    for (const [index, path] of added.entries()) {
      const own = (read[index] ?? []).map((object) => visibleRow(object));
      rowsOf.set(path, options.dropData === true ? [] : own);
      for (const row of own) {
        rows.push(row);
      }
      if (options.dropData === true) {
        files.delete(path);
      }
    }
    const removed: VisibleRow[] = [];
    for (const path of live) {
      if (!nextLive.has(path)) {
        const own = rowsOf.get(path) ?? [];
        for (const row of own) {
          removed.push(row);
        }
        rowsOf.delete(path);
        state.droppedFiles += 1;
        state.droppedRows += own.length;
      }
    }
    live = nextLive;
    return { rows, removed };
  };
  const handle = async (method: string, path: string, body: string) => {
    if (method === "GET" && path === "/catalog/v1/config") {
      return json(catalogConfig);
    }
    if (method === "GET" && path === eventsTablePath) {
      return eventsTable(options.events?.());
    }
    if (handlesNamespace(method, path)) {
      return namespaceRequest(state, method, path, body);
    }
    if (method === "POST" && path === tablesPath) {
      if (!state.namespaces.has(IDENTITY_NAMESPACE)) {
        return failure(404, "NoSuchNamespaceException");
      }
      const request: unknown = parseIcebergJson(body);
      const schema =
        Predicate.isObject(request) &&
        request["name"] === IDENTITY_BUILD_TABLE &&
        isIcebergSchema(request["schema"])
          ? request["schema"]
          : undefined;
      if (schema === undefined) {
        return failure(400, "BadRequestException");
      }
      if (metadata !== undefined) {
        return failure(409, "AlreadyExistsException");
      }
      metadata = createdMetadata(schema);
      version = 1;
      return describe();
    }
    if (path !== tablePath || metadata === undefined) {
      return failure(404, "NoSuchTableException");
    }
    if (method === "GET") {
      return describe();
    }
    const update: unknown = parseIcebergJson(body);
    if (!isCommit(update)) {
      return failure(400, "BadRequestException");
    }
    if (state.conflictNext > 0) {
      state.conflictNext -= 1;
      state.conflicts += 1;
      return failure(409, "CommitFailedException");
    }
    try {
      checkRequirements(metadata, update.requirements);
    } catch {
      state.conflicts += 1;
      return failure(409, "CommitFailedException");
    }
    const next = {
      ...applyUpdates(metadata, update.updates),
      "last-updated-ms": Date.now(),
    };
    const { rows, removed } = await addedRows(next);
    metadata = next;
    version += 1;
    state.commits += 1;
    if (removed.length > 0) {
      without(state.held, new Set(removed));
      unsink(removed);
    }
    if (state.hold) {
      state.held.push(...rows);
    } else {
      sink(rows);
    }
    return describe();
  };
  const original = globalThis.fetch;
  const install = () => {
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith(CATALOG_URL)) {
        return original(input, init);
      }
      const auth = new Headers(init?.headers).get("authorization");
      if (auth !== null && auth !== `Bearer ${LAKE_TOKEN}`) {
        return failure(401, "NotAuthorizedException");
      }
      const { pathname, searchParams } = new URL(url);
      if (pathname === "/catalog/v1/config") {
        state.warehouses.add(searchParams.get("warehouse"));
      }
      return handle(init?.method ?? "GET", pathname, bodyText(init?.body));
    };
  };
  const uninstall = () => {
    globalThis.fetch = original;
  };
  const writer = (token = LAKE_TOKEN) =>
    Effect.gen(function* connect() {
      const built: BuildWriter = yield* r2EventTables({ ...lake, token })
        .identityBuilds;
      return built;
    }).pipe(Effect.orDie);
  return {
    state,
    files,
    install,
    uninstall,
    writer,
    release: () => {
      sink(state.held.splice(0));
    },
    snapshots: () => metadata?.snapshots?.length ?? 0,
    metadata: () => metadata,
    relocate: (to: string) => {
      metadata =
        metadata === undefined ? undefined : { ...metadata, location: to };
    },
    amend: (change: Partial<TableMetadata>) => {
      metadata =
        metadata === undefined ? undefined : { ...metadata, ...change };
    },
    resolver,
    bucket,
    lake,
  };
};

export const resetIdentityBuilds = () => {
  visibleBuildRows.length = 0;
};
