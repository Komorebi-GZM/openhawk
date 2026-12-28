import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Layer } from "effect";

import { logged } from "../testing/logs.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import type { SnapshotChunk } from "./replay-store.ts";
import {
  committedBlock,
  ReplayStore,
  ReplayStoreError,
  bucketReplayStore,
  chunkKey,
  isSessionId,
} from "./replay-store.ts";

const chunk = (
  sessionId: string,
  startMs: number,
  body = `["w",{"timestamp":${startMs}}]\n`,
): SnapshotChunk => ({
  projectId: 1,
  sessionId,
  startMs,
  endMs: startMs + 500,
  uuid: `0193f6d2-7c1e-7000-8000-${String(startMs).padStart(12, "0")}`,
  body,
});

const blockOf = (item: SnapshotChunk) =>
  committedBlock(item.projectId, item.sessionId, chunkKey(item));

const setup = (pageSize?: number, maxDeleted?: number) => {
  const bucket = memoryBucket();
  const layer = Layer.succeed(
    ReplayStore,
    bucketReplayStore(bucket, pageSize, maxDeleted),
  );
  const run = <Value, Failure>(
    effect: Effect.Effect<Value, Failure, ReplayStore>,
  ) => Effect.provide(effect, layer);
  const put = (chunks: readonly SnapshotChunk[]) =>
    run(
      Effect.gen(function* putAll() {
        const store = yield* ReplayStore;
        yield* Effect.forEach(chunks, (item) => store.put(item));
      }),
    );
  const read = (chunks: readonly SnapshotChunk[]) =>
    run(
      Effect.gen(function* readBlocks() {
        const store = yield* ReplayStore;
        return yield* store.read(chunks.map((item) => blockOf(item)));
      }),
    );
  const deleteSessions = (sessionIds: readonly string[]) =>
    run(
      Effect.gen(function* deleteAll() {
        const store = yield* ReplayStore;
        return yield* store.deleteSessions(
          sessionIds.map((sessionId) => ({ projectId: 1, sessionId })),
        );
      }),
    );
  return { bucket, put, read, deleteSessions };
};

describe("chunkKey", () => {
  it("keeps identical retries stable and changed same-size bodies separate", () => {
    const original = chunk("s1", 42, "one");
    expect(chunkKey(original)).toBe(chunkKey({ ...original }));
    expect(chunkKey(original)).not.toBe(chunkKey({ ...original, body: "two" }));
  });
  it("puts the start, then the end, fixed width, so key order is start order", () => {
    expect(chunkKey(chunk("s1", 42))).toBe(
      "p/1/s/s1/0000000000042-0000000000542-0193f6d2-7c1e-7000-8000-000000000042-88f020618ec6655ea7ceae60888f1041175dacc68d0d83e600f799cf6dd94b7e.23.jsonl.gz",
    );
    expect(chunkKey(chunk("s1", -5))).toMatch(/^p\/1\/s\/s1\/0{13}-/u);
  });

  it("never ends a key before it starts", () => {
    expect(chunkKey({ ...chunk("s1", 42), endMs: 7 })).toMatch(
      /^p\/1\/s\/s1\/0{11}42-0{11}42-/u,
    );
  });
});

describe("committedBlock", () => {
  it("reads start, end and uncompressed size from a block key", () => {
    expect(blockOf(chunk("s1", 42))).toEqual({
      key: chunkKey(chunk("s1", 42)),
      startMs: 42,
      endMs: 542,
      size: 23,
    });
  });

  it("refuses keys that aren't blocks, and another session's blocks", () => {
    for (const key of [
      "p/1/s/s1/0000000000042-0000000000542-0193f6d2-7c1e-7000-8000-000000000042.jsonl",
      "p/1/s/s1/notes.txt",
      chunkKey(chunk("s10", 42)),
    ]) {
      expect(() => committedBlock(1, "s1", key)).toThrow(
        "Invalid committed recording block",
      );
    }
  });
});

describe("isSessionId", () => {
  it("takes session ids of up to 70 letters, digits and dashes, and refuses anything else", () => {
    expect(isSessionId("0193f6d2-7c1e-7000-8000-000000000001")).toBe(true);
    expect(isSessionId("a/b")).toBe(false);
    expect(isSessionId("..")).toBe(false);
    expect(isSessionId("")).toBe(false);
    expect(isSessionId("x".repeat(71))).toBe(false);
  });
});

describe("bucket ReplayStore", () => {
  it.effect(
    "stores a chunk gzipped, smaller than its body, and reads the body back",
    () =>
      Effect.gen(function* test() {
        const { bucket, put, read } = setup();
        const lines = Array.from(
          { length: 200 },
          (_item, index) =>
            `["w1",{"type":3,"data":{"source":1,"positions":[{"x":${index},"y":${index}}]},"timestamp":${index}}]\n`,
        ).join("");
        const stored = chunk("s1", 1, lines);
        yield* put([stored]);
        const object = bucket.objects.get(chunkKey(stored));
        expect(object).toBeInstanceOf(Uint8Array);
        const bytes = object instanceof Uint8Array ? object : new Uint8Array();
        expect([bytes[0], bytes[1]]).toEqual([0x1f, 0x8b]);
        expect(bytes.byteLength).toBeLessThan(lines.length / 5);
        expect(blockOf(stored).size).toBe(lines.length);
        expect(yield* read([stored])).toEqual([lines]);
      }),
  );

  it.effect("overwrites a chunk written twice", () =>
    Effect.gen(function* test() {
      const { bucket, put } = setup();
      yield* put([chunk("s1", 1), chunk("s1", 1)]);
      expect(bucket.objects.size).toBe(1);
    }),
  );

  it.effect("reads blocks in the order asked for", () =>
    Effect.gen(function* test() {
      const { put, read } = setup();
      yield* put([chunk("s1", 30), chunk("s1", 10)]);
      expect(yield* read([chunk("s1", 10), chunk("s1", 30)])).toEqual([
        '["w",{"timestamp":10}]\n',
        '["w",{"timestamp":30}]\n',
      ]);
    }),
  );

  it.effect("reads a deleted object as empty and logs it", () =>
    logged((lines) =>
      Effect.gen(function* test() {
        const { bucket, put, read } = setup();
        yield* put([chunk("s1", 1)]);
        bucket.objects.clear();
        expect(yield* read([chunk("s1", 1)])).toEqual([""]);
        expect(lines).toHaveLength(1);
        const [name = ""] = chunkKey(chunk("s1", 1)).split("/").slice(-1);
        expect(lines[0]).toContain(`"block":"${name}"`);
        expect(lines[0]).not.toContain("s1");
      }),
    ),
  );

  it.effect("deletes whole sessions across list pages, and nothing else", () =>
    Effect.gen(function* test() {
      const { bucket, put, deleteSessions } = setup(2);
      yield* put([
        chunk("s1", 1),
        chunk("s1", 2),
        chunk("s1", 3),
        chunk("s2", 4),
        chunk("s2", 5),
        chunk("s10", 1),
      ]);
      expect((yield* deleteSessions(["s1", "s2"])).objects).toBe(5);
      expect([...bucket.objects.keys()]).toEqual([chunkKey(chunk("s10", 1))]);
      expect(bucket.calls.deletes).toEqual([5]);
      expect((yield* deleteSessions(["s1"])).objects).toBe(0);
      expect(bucket.calls.deletes).toEqual([5]);
    }),
  );

  it.effect(
    "deletes at most its budget of objects a call, and names only the sessions it emptied",
    () =>
      Effect.gen(function* test() {
        const { bucket, put, deleteSessions } = setup(2, 3);
        yield* put([
          chunk("s1", 1),
          chunk("s1", 2),
          chunk("s2", 3),
          chunk("s2", 4),
          chunk("s3", 5),
        ]);
        const first = yield* deleteSessions(["s1", "s2", "s3"]);
        expect(first.objects).toBe(3);
        expect(first.emptied.map((session) => session.sessionId)).toEqual([
          "s1",
        ]);
        expect(bucket.objects.size).toBe(2);
        const second = yield* deleteSessions(["s2", "s3"]);
        expect(second.objects).toBe(2);
        expect(second.emptied.map((session) => session.sessionId)).toEqual([
          "s2",
          "s3",
        ]);
        expect(bucket.objects.size).toBe(0);
      }),
  );

  it.effect(
    "deletes many sessions' objects in calls of at most 1000 keys",
    () =>
      Effect.gen(function* test() {
        const { bucket, deleteSessions } = setup();
        const sessions = Array.from(
          { length: 50 },
          (_item, index) => `s${index}`,
        );
        for (const sessionId of sessions) {
          for (let block = 0; block < 30; block += 1) {
            bucket.objects.set(
              `p/1/s/${sessionId}/${String(block).padStart(13, "0")}-x.jsonl`,
              "",
            );
          }
        }
        bucket.objects.set("p/2/s/s0/0000000000000-x.jsonl", "");
        expect((yield* deleteSessions(sessions)).objects).toBe(1500);
        expect(bucket.calls.deletes).toEqual([1000, 500]);
        expect([...bucket.objects.keys()]).toEqual([
          "p/2/s/s0/0000000000000-x.jsonl",
        ]);
      }),
  );

  it.effect("fails with ReplayStoreError when the bucket does", () =>
    Effect.gen(function* test() {
      const { bucket, put } = setup();
      bucket.control.failing = true;
      expect(Exit.isFailure(yield* Effect.exit(put([chunk("s1", 1)])))).toBe(
        true,
      );
      const failure = yield* Effect.gen(function* failingPut() {
        const store = yield* ReplayStore;
        return yield* Effect.flip(store.put(chunk("s1", 1)));
      }).pipe(
        Effect.provide(Layer.succeed(ReplayStore, bucketReplayStore(bucket))),
      );
      expect(failure).toBeInstanceOf(ReplayStoreError);
    }),
  );
});
