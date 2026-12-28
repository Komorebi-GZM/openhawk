import { describe } from "@effect/vitest";
import { Effect } from "effect";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

import { r2Blobs } from "../../stacks/cloudflare/blobs.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import type { BlobsUnderTest } from "./blobs.contract.ts";
import { blobsContract } from "./blobs.contract.ts";

const workerd = () =>
  new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default { fetch: () => new Response(null) };",
      r2Buckets: ["BLOBS"],
    }),
  );

const r2Bucket = (miniflare: Miniflare) =>
  Effect.map(
    Effect.promise(() => miniflare.getR2Bucket("BLOBS")),
    (bucket) =>
      r2Blobs({
        put: async (key, value) =>
          bucket.put(
            key,
            value instanceof ReadableStream
              ? new Uint8Array(await new Response(value).arrayBuffer())
              : value,
          ),
        get: (key) => bucket.get(key),
        head: (key) => bucket.head(key),
        list: (options) => bucket.list(options),
        delete: (keys) => bucket.delete(keys),
      }),
  );

const r2: BlobsUnderTest = {
  open: Effect.gen(function* () {
    const running = yield* Effect.acquireRelease(
      Effect.sync(workerd),
      (miniflare) => Effect.promise(() => miniflare.dispose()),
    );
    const stopped = workerd();
    const unreachable = yield* r2Bucket(stopped);
    yield* Effect.promise(() => stopped.dispose());
    return {
      blobs: yield* r2Bucket(running),
      down: unreachable,
    };
  }),
};

const memory: BlobsUnderTest = {
  open: Effect.sync(() => {
    const down = memoryBucket();
    down.control.failing = true;
    return { blobs: memoryBucket(), down };
  }),
};

describe.each([
  ["R2 in workerd", r2],
  ["memory", memory],
])("Blobs on %s", (_name, under) => {
  blobsContract(under);
});
