import { Worker } from "node:worker_threads";

import { expect, it } from "@effect/vitest";

import { RESPONSE_BYTES } from "./admission.ts";
import {
  ELEMENT_SEPARATOR,
  FIELD_SEPARATOR,
  PACK_BUCKETS,
} from "./compile/pack-plan.ts";

const ROWS = 50_000;
const MB = 1024 * 1024;
const hex = (text: string) => Buffer.from(text, "utf8").toString("hex");

const element = (index: number) => {
  const shopId = `shop-${String(index % 12_000).padStart(27, "0")}`;
  const day = new Date(Date.UTC(2026, 10, 5 + (index % 40)))
    .toISOString()
    .slice(0, 10);
  const copies = String(((index * 7919) % 100_000) / 7);
  return [hex(shopId), hex(day), copies, "1", "1", "3"].join(FIELD_SEPARATOR);
};

const buckets = Array.from({ length: PACK_BUCKETS }, (_unused, bucket) => {
  const elements: string[] = [];
  for (let index = bucket; index < ROWS; index += PACK_BUCKETS) {
    elements.push(element(index));
  }
  return {
    c0: bucket.toString(16).padStart(2, "0"),
    c1: elements.join(ELEMENT_SEPARATOR),
    c2: elements.length,
    _p0: 1,
    _p1: 1,
    _n: elements.length * 3,
  };
});

interface Report {
  readonly rows: number;
  readonly grownBytes: number;
  readonly jsonBytes: number;
}

const isReport = (value: unknown): value is Report =>
  typeof value === "object" &&
  value !== null &&
  "rows" in value &&
  "grownBytes" in value &&
  "jsonBytes" in value;

it("unpacks 50,000 rollup rows with at most 64 MB of old-generation heap, under the byte guards", async () => {
  const packedBytes = Buffer.byteLength(JSON.stringify(buckets));
  expect(packedBytes).toBeLessThan(RESPONSE_BYTES);
  const report = await new Promise<unknown>((resolve, reject) => {
    const worker = new Worker(
      new URL("testing/unpack-memory-worker.ts", import.meta.url),
      {
        workerData: buckets,
        resourceLimits: { maxOldGenerationSizeMb: 64 },
      },
    );
    worker.once("message", resolve);
    worker.once("error", reject);
  });
  if (!isReport(report)) {
    throw new Error("No report from the worker");
  }
  expect(report.rows).toBe(ROWS);
  expect(report.grownBytes).toBeLessThan(64 * MB);
  expect(report.jsonBytes).toBeLessThan(RESPONSE_BYTES);
}, 60_000);
