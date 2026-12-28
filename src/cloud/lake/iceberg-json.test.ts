import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { expect, it } from "@effect/vitest";
import { parseIcebergJson } from "icebird/src/json.js";

setFlagsFromString("--expose-gc");
const heapUsed = () => {
  const collect: unknown = runInNewContext("gc");
  if (typeof collect === "function") {
    Reflect.apply(collect, undefined, []);
    Reflect.apply(collect, undefined, []);
  }
  return process.memoryUsage().heapUsed;
};

const SNAPSHOTS = 10_080;

const snapshot = (index: number) => {
  const id = 4_611_686_018_427_387_904n + BigInt(index);
  return `{"snapshot-id":${id},"parent-snapshot-id":${id - 1n},"sequence-number":${index},"timestamp-ms":1797906874827,"manifest-list":"s3://lake/${"a".repeat(120)}/metadata/snap-${id}-0-01a29b99-c089-756a-b4b6-b4bc78ad7bcf.avro","summary":{"operation":"append","commit-id":"tx-e4ad01939d9e74196ddd94f491bc${index}","added-data-files":"1","added-records":"1331","total-records":"${index * 1331}","total-data-files":"${index}"},"schema-id":0}`;
};

it("reads a week of snapshots without holding far more than their text", () => {
  const before = heapUsed();
  const metadata: unknown = parseIcebergJson(
    `{"snapshots":[${Array.from({ length: SNAPSHOTS }, (_unused, index) => snapshot(index)).join(",")}]}`,
  );
  const held = heapUsed() - before;
  expect(metadata).toHaveProperty("snapshots.length", SNAPSHOTS);
  expect(metadata).toHaveProperty(
    "snapshots.7.snapshot-id",
    4_611_686_018_427_387_911n,
  );
  expect(held / SNAPSHOTS).toBeLessThan(3000);
});

it.each([
  "",
  "plain text",
  String.raw`a "quoted" \ slash / and \n that stays`,
  "\u0000\b\f\n\r\t\u001F",
  "é 漢 😀 \uD83D alone \uDE00",
  "x".repeat(100_000),
  '"'.repeat(1000),
])("reads a string as JSON.parse does (%#)", (text) => {
  expect(parseIcebergJson(JSON.stringify({ [text]: [text, text] }))).toEqual({
    [text]: [text, text],
  });
});

it.each(['"open', String.raw`"ends in a slash\"`, String.raw`"cut \u00`])(
  "refuses a string that doesn't end (%s)",
  (text) => {
    const read = (): unknown => parseIcebergJson(text);
    expect(read).toThrow("unterminated string");
  },
);
