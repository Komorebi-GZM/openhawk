import type { StreamRecord } from "../storage/stream-record.ts";
import { STAND_IN_PROJECT } from "./query-stand-in.ts";

export const record = (
  index: number,
  properties: Readonly<Record<string, unknown>>,
  fields: Partial<StreamRecord> = {},
): StreamRecord => ({
  project_id: STAND_IN_PROJECT,
  uuid: `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`,
  event: "example",
  distinct_id: `d${index}`,
  properties: JSON.stringify(properties),
  timestamp: "2026-12-15T11:00:00.000000Z",
  received_at: "2026-12-15T11:00:00.000000Z",
  kind: "event",
  session_id: null,
  request_index: 0,
  process_person:
    typeof properties["$process_person_profile"] === "boolean"
      ? properties["$process_person_profile"]
      : null,
  ...fields,
});

export const values = (key: string, items: readonly unknown[]) =>
  items.map((item, index) =>
    record(index + 1, item === undefined ? {} : { [key]: item }),
  );

export const at = (index: number, timestamp: string): StreamRecord =>
  record(index, {}, { timestamp });
