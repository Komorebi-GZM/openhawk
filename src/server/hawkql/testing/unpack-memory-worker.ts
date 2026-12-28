import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { parentPort, workerData } from "node:worker_threads";

import { Effect } from "effect";

import type { PackPlan } from "../compile/pack-plan.ts";
import { ty } from "../compile/types.ts";
import { packedRows } from "../read-packed.ts";

setFlagsFromString("--expose-gc");
const collect = (): void => {
  const gc: unknown = runInNewContext("gc");
  if (typeof gc === "function") {
    Reflect.apply(gc, undefined, []);
  }
};

const PLAN: PackPlan = {
  columns: [
    { label: "shop", base: "string", ty: ty("string") },
    { label: "day", base: "string", ty: ty("string") },
    { label: "copies", base: "float", ty: ty("float") },
  ],
  order: [],
  limit: 50_000,
  offset: 0,
  probe: false,
};

const buckets: unknown = workerData;
if (!Array.isArray(buckets)) {
  throw new Error("Expected buckets");
}
collect();
const before = process.memoryUsage().heapUsed;
const shape = Effect.runSync(packedRows(1, PLAN, buckets));
collect();
const after = process.memoryUsage().heapUsed;
parentPort?.postMessage(
  {
    rows: shape.results.length,
    grownBytes: after - before,
    jsonBytes: Buffer.byteLength(JSON.stringify(shape.results)),
  },
  [],
);
