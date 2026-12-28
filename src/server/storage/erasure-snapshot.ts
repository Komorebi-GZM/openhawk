import type { TableMetadata } from "../../cloud/lake/iceberg.ts";

type Snapshot = NonNullable<TableMetadata["snapshots"]>[number];

const ERASURE_PROPERTY = "openhawk.erasure";

export const erasureSummary = (token: string) => ({
  [ERASURE_PROPERTY]: token,
});

const erasureOf = ({ summary }: Snapshot): unknown =>
  Reflect.get(summary, ERASURE_PROPERTY);

export const isErasure = (snapshot: Snapshot) =>
  (snapshot.summary.operation === "overwrite" ||
    snapshot.summary.operation === "delete") &&
  typeof erasureOf(snapshot) === "string";

export const hasErasure = (metadata: TableMetadata, token: string) =>
  (metadata.snapshots ?? []).some((snapshot) => erasureOf(snapshot) === token);
