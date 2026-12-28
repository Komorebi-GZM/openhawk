import { describe, expect, it } from "@effect/vitest";
import { Data, Effect, Option } from "effect";

import { CopyDropped, splitBody } from "./split-body.ts";

const CHUNK = 1024;
const LAG = 4 * CHUNK;

const patterned = (length: number) =>
  Uint8Array.from({ length }, (_value, index) => (index * 31) % 251);

const chunked = (bytes: Uint8Array, size = CHUNK) => {
  let offset = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull: (controller) => {
        if (offset >= bytes.byteLength) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.slice(offset, offset + size));
        offset += size;
      },
      cancel: () => {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, cancelled: () => cancelled, sent: () => offset };
};

const failingAfter = (chunks: number) => {
  let sent = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull: (controller) => {
        if (sent < chunks) {
          sent += 1;
          controller.enqueue(patterned(CHUNK));
          return;
        }
        controller.error(new Error("client went away"));
      },
    },
    { highWaterMark: 0 },
  );
};

const chunksOf = async (stream: ReadableStream<Uint8Array> | null) => {
  const chunks: Uint8Array[] = [];
  if (stream === null) {
    return chunks;
  }
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return chunks;
};

class ReadRefused extends Data.TaggedError("ReadRefused")<{
  readonly dropped: boolean;
}> {}

const readAll = (stream: ReadableStream<Uint8Array> | null) =>
  Effect.tryPromise({
    try: () => chunksOf(stream),
    catch: (error) =>
      new ReadRefused({ dropped: error instanceof CopyDropped }),
  });

const joined = (chunks: readonly Uint8Array[]) => {
  const bytes = new Uint8Array(
    chunks.reduce((total, chunk) => total + chunk.byteLength, 0),
  );
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

const outcome = (stream: ReadableStream<Uint8Array> | null) =>
  readAll(stream).pipe(
    Effect.match({
      onFailure: () => "failed",
      onSuccess: joined,
    }),
  );

const failedRead = (stream: ReadableStream<Uint8Array> | null) =>
  readAll(stream).pipe(
    Effect.match({
      onFailure: ({ dropped }) => (dropped ? "CopyDropped" : "another failure"),
      onSuccess: () => "read to the end",
    }),
  );

const reasonOf = (dropped: Effect.Effect<never, CopyDropped>) =>
  dropped.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
    Effect.timeoutOption("200 millis"),
    Effect.map(Option.getOrElse(() => "not dropped")),
  );

const pendingFor = (read: Promise<unknown>) =>
  Effect.promise(async () =>
    Promise.race([
      read.then(() => false),
      new Promise<boolean>((resolve) => {
        setTimeout(resolve, 100, true);
      }),
    ]),
  );

describe("splitBody", () => {
  it.live("gives the primary and the copy every byte, each its own", () =>
    Effect.gen(function* test() {
      const bytes = patterned(10 * CHUNK + 7);
      const body = yield* splitBody(chunked(bytes).stream, LAG);
      const [primary, copy] = yield* Effect.all(
        [readAll(body.primary), readAll(body.copy)],
        { concurrency: "unbounded" },
      );
      expect(joined(primary)).toEqual(bytes);
      expect(joined(copy)).toEqual(bytes);
      expect(copy[0]).not.toBe(primary[0]);
      expect(yield* reasonOf(body.dropped)).toBe("not dropped");
    }),
  );

  it.live("lets the copy read only what the primary has read", () =>
    Effect.gen(function* test() {
      const source = chunked(patterned(8 * CHUNK));
      const body = yield* splitBody(source.stream, LAG);
      const copy = body.copy?.getReader();
      const first = copy?.read() ?? Promise.resolve();
      expect(yield* pendingFor(first)).toBe(true);
      expect(source.sent()).toBe(0);
      yield* Effect.promise(async () => body.primary?.getReader().read());
      expect(yield* pendingFor(first)).toBe(false);
      expect(source.sent()).toBe(CHUNK);
    }),
  );

  it.live("gives the copy the whole body after the primary cancels it", () =>
    Effect.gen(function* test() {
      const bytes = patterned(10 * CHUNK);
      const body = yield* splitBody(chunked(bytes).stream, LAG);
      const primary = body.primary?.getReader();
      yield* Effect.promise(async () => primary?.read());
      yield* Effect.promise(async () => primary?.cancel());
      expect(yield* outcome(body.copy)).toEqual(bytes);
    }),
  );

  it.live(
    "gives the copy the whole body when the primary fails before reading any",
    () =>
      Effect.gen(function* test() {
        const bytes = patterned(10 * CHUNK);
        const body = yield* splitBody(chunked(bytes).stream, LAG);
        yield* body.primaryStopped;
        expect(yield* outcome(body.copy)).toEqual(bytes);
      }),
  );

  it.live(
    "drops a copy that falls behind and fails its read, and keeps the primary going",
    () =>
      Effect.gen(function* test() {
        const bytes = patterned(10 * CHUNK);
        const body = yield* splitBody(chunked(bytes).stream, LAG);
        const copy = body.copy;
        expect(joined(yield* readAll(body.primary))).toEqual(bytes);
        expect(yield* reasonOf(body.dropped)).toBe("CopyFellBehind");
        expect(yield* failedRead(copy)).toBe("CopyDropped");
      }),
  );

  it.live(
    "gives a waiting copy one chunk bigger than the lag limit after the primary cancels",
    () =>
      Effect.gen(function* test() {
        const bytes = patterned(LAG + 1);
        const body = yield* splitBody(chunked(bytes, LAG + 1).stream, LAG);
        yield* Effect.promise(async () => body.primary?.cancel());
        expect(yield* outcome(body.copy)).toEqual(bytes);
        expect(yield* reasonOf(body.dropped)).toBe("not dropped");
      }),
  );

  it.live("fails the copy when the request body fails", () =>
    Effect.gen(function* test() {
      const body = yield* splitBody(failingAfter(2), LAG);
      const copy = body.copy;
      expect(yield* outcome(body.primary)).toBe("failed");
      expect(yield* reasonOf(body.dropped)).toBe("RequestBodyFailed");
      expect(yield* failedRead(copy)).toBe("CopyDropped");
    }),
  );

  it.live(
    "names the primary when the body fails after the primary stopped reading",
    () =>
      Effect.gen(function* test() {
        const body = yield* splitBody(failingAfter(2), LAG);
        yield* body.primaryStopped;
        expect(yield* outcome(body.copy)).toBe("failed");
        expect(yield* reasonOf(body.dropped)).toBe("PrimaryStoppedReading");
      }),
  );

  it.live("keeps the primary reading when the copy stops", () =>
    Effect.gen(function* test() {
      const bytes = patterned(10 * CHUNK);
      const body = yield* splitBody(chunked(bytes).stream, LAG);
      yield* Effect.promise(async () => body.copy?.cancel());
      expect(yield* outcome(body.primary)).toEqual(bytes);
      expect(yield* reasonOf(body.dropped)).toBe("not dropped");
    }),
  );

  it.live(
    "fails the copy and cancels the request body when cut after the primary is gone",
    () =>
      Effect.gen(function* test() {
        const source = chunked(patterned(10 * CHUNK));
        const body = yield* splitBody(source.stream, LAG);
        const copy = body.copy;
        yield* body.primaryStopped;
        yield* body.cut;
        expect(yield* reasonOf(body.dropped)).toBe("CopyCut");
        expect(yield* failedRead(copy)).toBe("CopyDropped");
        expect(source.cancelled()).toBe(true);
      }),
  );

  it.live("leaves a copy that read the whole body alone when cut", () =>
    Effect.gen(function* test() {
      const bytes = patterned(3 * CHUNK);
      const body = yield* splitBody(chunked(bytes).stream, LAG);
      yield* Effect.all([readAll(body.primary), readAll(body.copy)], {
        concurrency: "unbounded",
      });
      yield* body.cut;
      expect(yield* reasonOf(body.dropped)).toBe("not dropped");
    }),
  );
});
