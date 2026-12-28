import { Result } from "effect";

import type { IngestEvent } from "../ingest/envelope.ts";
import { isoAt } from "../lib/time.ts";
import {
  decodeStreamRecord,
  MAX_STREAM_ROW_BYTES,
  propertiesJson,
  streamRowBytes,
} from "./stream-record.ts";

export const recordWithSentAt = (
  fields: object,
  properties: IngestEvent["properties"],
  { receivedAt, clockSkewMs }: IngestEvent,
) =>
  Result.gen(function* recorded() {
    if (clockSkewMs !== undefined) {
      const $sent_at = isoAt(Date.parse(receivedAt) + clockSkewMs);
      const row = yield* decodeStreamRecord({
        ...fields,
        properties: yield* propertiesJson({ ...properties, $sent_at }),
      });
      if (streamRowBytes(row) <= MAX_STREAM_ROW_BYTES) {
        return row;
      }
    }
    return yield* decodeStreamRecord({
      ...fields,
      properties: yield* propertiesJson(properties),
    });
  });
