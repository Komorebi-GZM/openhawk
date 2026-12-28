import { Data, Effect } from "effect";

import { sqlString } from "../../cloud/lake/lake-sql.ts";
import type { IdentityBuild } from "../../identity-log/identity-log.ts";
import { DISTINCT_ID_KEY_SQL } from "../../persons/person-key.ts";
import type { AliasState } from "./identity-log.ts";

export const IDENTITY_NAMESPACE = "identity";
export const IDENTITY_BUILD_TABLE = "identity_state";
export const IDENTITY_BUILD_RELATION = `${IDENTITY_NAMESPACE}.${IDENTITY_BUILD_TABLE}`;

export const IDENTITY_TABLE = {
  namespace: IDENTITY_NAMESPACE,
  table: IDENTITY_BUILD_TABLE,
} as const;

export const IDENTITY_BUILD_SCHEMA = {
  type: "struct",
  "schema-id": 0,
  fields: [
    { id: 1, name: "project_id", required: true, type: "long" },
    { id: 2, name: "build_id", required: true, type: "string" },
    { id: 3, name: "batch", required: true, type: "int" },
    { id: 4, name: "distinct_id", required: false, type: "string" },
    { id: 5, name: "person_key", required: false, type: "string" },
    { id: 6, name: "received_after", required: false, type: "timestamptz" },
    { id: 7, name: "received_through", required: false, type: "timestamptz" },
    { id: 8, name: "cutoff_received_at", required: false, type: "timestamptz" },
    { id: 9, name: "checksum", required: true, type: "long" },
  ],
} as const;

export const BUILD_CHUNK_ROWS = 250_000;
export const STATE_PAGE = 5000;
export const BATCH_LIMIT = 50_000;
export const MAX_BATCHES = 16;
export const PENDING_TIMEOUT_MS = 15 * 60 * 1000;

export interface IdentityBuildRow {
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

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/u;

const fnv20 = (text: string): number => {
  let hash = 0x81_1c_9d_c5;
  for (let index = 0; index < text.length; index += 1) {
    const point = text.codePointAt(index) ?? 0;
    const unit =
      point > 0xff_ff ? 0xd8_00 + ((point - 0x1_00_00) >>> 10) : point;
    hash ^= unit & 0xff;
    hash = Math.imul(hash, 0x01_00_01_93) >>> 0;
    hash ^= unit >>> 8;
    hash = Math.imul(hash, 0x01_00_01_93) >>> 0;
  }
  return hash >>> 12;
};

const NULL = "\u0001";
const rowChecksum = (
  row: Omit<IdentityBuildRow, "checksum" | "project_id">,
): number =>
  row.distinct_id === null
    ? fnv20(`sentinel\u0000${row.build_id}\u0000${String(row.batch)}`)
    : fnv20(
        [
          String(row.batch),
          row.distinct_id,
          row.person_key ?? NULL,
          row.received_after ?? NULL,
          row.received_through ?? NULL,
          row.cutoff_received_at ?? NULL,
        ].join("\u0000"),
      );

const buildRow = (
  row: Omit<IdentityBuildRow, "checksum">,
): IdentityBuildRow => ({ ...row, checksum: rowChecksum(row) });

export const PROOF_ID = "";

export const aliasRows = (
  projectId: number,
  buildId: string,
  batch: number,
  state: AliasState,
  tombstone: boolean,
): IdentityBuildRow[] => {
  // A row for PROOF_ID would forge the proof.
  if (state.distinctId === PROOF_ID) {
    return [];
  }
  const common = {
    project_id: projectId,
    build_id: buildId,
    batch,
    distinct_id: state.distinctId,
    cutoff_received_at: state.cutoff,
  };
  if (state.entry === null) {
    return state.cutoff === null && !tombstone
      ? []
      : [
          buildRow({
            ...common,
            person_key: null,
            received_after: null,
            received_through: null,
          }),
        ];
  }
  const rows: IdentityBuildRow[] = [];
  let after: string | null = null;
  for (const interval of state.entry.retired) {
    rows.push(
      buildRow({
        ...common,
        person_key: interval.key,
        received_after: after,
        received_through: interval.through,
      }),
    );
    after = interval.through;
  }
  rows.push(
    buildRow({
      ...common,
      person_key: state.entry.key,
      received_after: after,
      received_through: null,
    }),
  );
  return rows;
};

export const sentinelRow = (
  projectId: number,
  buildId: string,
  batch: number,
): IdentityBuildRow =>
  buildRow({
    project_id: projectId,
    build_id: buildId,
    batch,
    distinct_id: null,
    person_key: null,
    received_after: null,
    received_through: null,
    cutoff_received_at: null,
  });

const checkPin = (
  projectId: number,
  build: Pick<IdentityBuild, "id" | "batch">,
) => {
  if (
    !Number.isSafeInteger(projectId) ||
    projectId <= 0 ||
    !UUID.test(build.id) ||
    !Number.isSafeInteger(build.batch) ||
    build.batch < 0
  ) {
    throw new Error("Invalid identity build pin");
  }
};

export const JOINED_PERSON_KEY = `coalesce(identity_key, ${DISTINCT_ID_KEY_SQL})`;
export const PROOF_FAILURE =
  "concat('openhawk identity build not visible ', CAST(base_rows AS VARCHAR))";

export const buildProbe = (
  builds: string,
  projectId: number,
  build: Pick<IdentityBuild, "id" | "batch">,
): string => {
  checkPin(projectId, build);
  return `SELECT count(*) AS build_rows, sum(checksum) AS build_checksum FROM ${builds} WHERE project_id = ${projectId} AND build_id = ${sqlString(build.id)} AND batch <= ${build.batch}`;
};

export const probeMatches = (
  build: Pick<IdentityBuild, "rows" | "checksum">,
  rows: readonly Readonly<Record<string, unknown>>[],
): boolean =>
  rows.length === 1 &&
  Number(rows[0]?.["build_rows"]) === build.rows &&
  Number(rows[0]?.["build_checksum"] ?? 0) === build.checksum;

export class IdentityBuildFailed extends Data.TaggedError(
  "IdentityBuildFailed",
)<{ readonly cause: unknown }> {}

export const attempt = <Value>(run: () => Promise<Value>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new IdentityBuildFailed({ cause }),
  });

export interface BuildWriter {
  readonly append: (
    rows: readonly IdentityBuildRow[],
  ) => Effect.Effect<void, IdentityBuildFailed>;
  readonly collect: (
    keys: ReadonlySet<string>,
  ) => Effect.Effect<CollectResult, IdentityBuildFailed>;
}

export const buildKey = (projectId: number, buildId: string) =>
  `${String(projectId)}/${buildId}`;

export interface CollectResult {
  readonly files: number;
  readonly rows: number;
  readonly collected: readonly string[];
  readonly mixed: readonly string[];
}

export const rowBytes = (row: IdentityBuildRow): number =>
  [
    row.build_id,
    row.distinct_id ?? "",
    row.person_key ?? "",
    row.received_after ?? "",
    row.received_through ?? "",
    row.cutoff_received_at ?? "",
  ].reduce((sum, value) => sum + value.length, 24);
