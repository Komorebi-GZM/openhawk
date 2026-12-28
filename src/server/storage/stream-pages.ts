import { Result } from "effect";

import {
  checkStreamNumbers,
  MAX_STREAM_ROW_BYTES,
  MAX_STREAM_SEND_BYTES,
  streamRowBytes,
} from "./stream-record.ts";
import type { StreamRecord } from "./stream-record.ts";

export const pages = (rows: StreamRecord[], oversized: string[]) =>
  Result.gen(function* paged() {
    const result: StreamRecord[][] = [];
    let page: StreamRecord[] = [];
    let bytes = 2;
    for (const row of rows) {
      yield* checkStreamNumbers(row);
      const size = streamRowBytes(row);
      if (size > MAX_STREAM_ROW_BYTES) {
        oversized.push(row.uuid);
        continue;
      }
      if (page.length > 0 && bytes + size + 1 > MAX_STREAM_SEND_BYTES) {
        result.push(page);
        page = [];
        bytes = 2;
      }
      bytes += size + (page.length > 0 ? 1 : 0);
      page.push(row);
    }
    if (page.length > 0) {
      result.push(page);
    }
    return result;
  });
