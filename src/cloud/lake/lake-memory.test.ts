import { Worker } from "node:worker_threads";

import { expect, it } from "@effect/vitest";
import { Schema } from "effect";

const MB = 1024 * 1024;

const Report = Schema.Struct({
  rows: Schema.Finite,
  sentRows: Schema.Finite,
  heldBytes: Schema.Finite,
});

it("reads the largest answer of 180 columns with at most 200 MB of old-generation heap, and keeps none of its pieces", async () => {
  const report = await new Promise<unknown>((resolve, reject) => {
    const worker = new Worker(
      new URL("testing/lake-memory-worker.ts", import.meta.url),
      { resourceLimits: { maxOldGenerationSizeMb: 200 } },
    );
    worker.once("message", resolve);
    worker.once("error", reject);
  });
  const { rows, sentRows, heldBytes } =
    Schema.decodeUnknownSync(Report)(report);
  expect(rows).toBe(sentRows);
  expect(heldBytes).toBeLessThan(MB);
}, 60_000);
