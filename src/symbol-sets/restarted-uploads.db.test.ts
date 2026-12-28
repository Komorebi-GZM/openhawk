import { assert, expect } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber } from "effect";

import { onEachDatabase, portableSql } from "../server/testing/databases.ts";
import {
  bucket,
  cleanUp,
  post,
  put,
  seedShop,
  startOne,
  storedSets,
  UPLOAD,
  uploadOne,
} from "../server/testing/symbol-sets.ts";
import { SymbolSets } from "./symbol-sets.ts";

const restarted = (first: string | undefined) =>
  Effect.gen(function* () {
    yield* seedShop;
    if (first !== undefined) {
      yield* uploadOne("chunk-a", first);
    }
    const options = { force: first !== undefined };
    const changed = { content_hash: "abc2" };
    const late = yield* startOne("chunk-a", changed, options);
    const arrived = yield* Deferred.make<void>();
    const { promise, resolve } = Promise.withResolvers<void>();
    bucket.control.beforePut = () => {
      bucket.control.beforePut = undefined;
      Deferred.doneUnsafe(arrived, Exit.void);
      return promise;
    };
    const sending = yield* Effect.forkChild(
      put(late.putUrl, new Uint8Array(UPLOAD.length)),
    );
    yield* Deferred.await(arrived);
    const again = yield* startOne("chunk-a", changed, options);
    expect((yield* put(again.putUrl, UPLOAD)).status).toBe(200);
    const finish = post("/symbol_sets/bulk_finish_upload", {
      content_hashes: { [again.id]: "abc2" },
    });
    return {
      finish,
      land: Effect.andThen(Effect.sync(resolve), Fiber.join(sending)),
    };
  });

const onlyTheNewUpload = Effect.gen(function* () {
  yield* cleanUp;
  expect([...bucket.objects.values()]).toEqual([UPLOAD]);
  expect(yield* storedSets).toEqual([{ ref: "chunk-a", hash: "abc2" }]);
  expect(
    yield* portableSql(
      "select storage_key as key from error_tracking_symbol_sets",
    ),
  ).toEqual([{ key: [...bucket.objects.keys()][0] }]);
});

const finishWith = (id: string, hash: string) =>
  post("/symbol_sets/bulk_finish_upload", { content_hashes: { [id]: hash } });

const REFUSED = { status: 400, body: { code: "file_not_found" } };

onEachDatabase("SymbolSets restarted uploads", (it) => {
  it.effect.each([undefined, "abc1"])(
    "keep the new file when the first upload lands late, over %s",
    (first) =>
      Effect.gen(function* test() {
        const { finish, land } = yield* restarted(first);
        expect((yield* land).status).toBe(403);
        expect((yield* finish).status).toBe(200);
        yield* onlyTheNewUpload;
      }),
  );

  it.effect.each([undefined, "abc1"])(
    "leave no file behind when the first upload lands after the cleanup, over %s",
    (first) =>
      Effect.gen(function* test() {
        const { finish, land } = yield* restarted(first);
        expect((yield* finish).status).toBe(200);
        yield* cleanUp;
        expect((yield* land).status).toBe(403);
        yield* onlyTheNewUpload;
      }),
  );

  it.effect.each([undefined, "abc1"])(
    "don't take the hash of the first upload when its finish comes late, over %s",
    (first) =>
      Effect.gen(function* test() {
        yield* seedShop;
        if (first !== undefined) {
          yield* uploadOne("chunk-a", first);
        }
        const options = { force: true };
        const late = yield* startOne(
          "chunk-a",
          { content_hash: "abc2" },
          options,
        );
        expect((yield* put(late.putUrl, UPLOAD)).status).toBe(200);
        const again = yield* startOne(
          "chunk-a",
          { content_hash: "abc3" },
          options,
        );
        const newer = UPLOAD.toReversed();
        expect((yield* put(again.putUrl, newer)).status).toBe(200);
        expect(yield* finishWith(late.id, "abc2")).toMatchObject(REFUSED);
        expect((yield* finishWith(again.id, "abc3")).status).toBe(200);
        expect(yield* finishWith(late.id, "abc2")).toMatchObject(REFUSED);
        yield* cleanUp;
        expect([...bucket.objects.values()]).toEqual([newer]);
        expect(yield* storedSets).toEqual([{ ref: "chunk-a", hash: "abc3" }]);
      }),
  );

  it.effect("finish only the file they checked", () =>
    Effect.gen(function* test() {
      yield* seedShop;
      const { id } = yield* startOne("chunk-a");
      const sets = yield* SymbolSets;
      const [checked] = yield* sets.byIds(1, [id]);
      yield* startOne("chunk-a");
      expect(
        yield* sets.finish([
          {
            projectId: 1,
            id,
            storageKey: checked?.storageKey ?? "",
            pendingKey: null,
            contentHash: "abc1",
          },
        ]),
      ).toBe(false);
      expect(yield* storedSets).toEqual([
        { ref: "chunk-a", hash: null },
        { ref: `replaced:${checked?.storageKey}`, hash: null },
      ]);
    }),
  );

  it.effect("replace several files together, or none of them", () =>
    Effect.gen(function* test() {
      yield* seedShop;
      const chunks = ["chunk-a", "chunk-b"];
      const replaced = yield* Effect.forEach(chunks, (chunk) =>
        Effect.andThen(
          uploadOne(chunk),
          startOne(chunk, { content_hash: "abc2" }, { force: true }),
        ),
      );
      const finish = post("/symbol_sets/bulk_finish_upload", {
        content_hashes: Object.fromEntries(
          replaced.map(({ id }) => [id, "abc2"]),
        ),
      });
      const hashed = (hash: string) => chunks.map((ref) => ({ ref, hash }));
      for (const { putUrl } of replaced) {
        expect(yield* finish).toMatchObject(REFUSED);
        expect(yield* storedSets).toEqual(hashed("abc1"));
        expect((yield* put(putUrl, UPLOAD.toReversed())).status).toBe(200);
      }
      const sets = yield* SymbolSets;
      const [first, second] = yield* sets.byIds(
        1,
        replaced.map(({ id }) => id),
      );
      assert.isDefined(first);
      assert.isDefined(second);
      const upload = { projectId: 1, contentHash: "abc2" };
      expect(
        yield* sets.finish([
          { ...upload, ...first },
          { ...upload, ...second, pendingKey: null },
        ]),
      ).toBe(false);
      expect(yield* storedSets).toEqual(hashed("abc1"));
      expect((yield* finish).status).toBe(200);
      yield* cleanUp;
      expect(yield* storedSets).toEqual(hashed("abc2"));
      expect([...bucket.objects.values()]).toEqual([
        UPLOAD.toReversed(),
        UPLOAD.toReversed(),
      ]);
    }),
  );

  it.effect.each([0, null])(
    "take no empty file, with a declared length of %s",
    (length) =>
      Effect.gen(function* test() {
        yield* seedShop;
        const { id, putUrl } = yield* startOne("chunk-a", {
          content_length: length,
        });
        expect((yield* put(putUrl, new Uint8Array())).status).toBe(200);
        expect(yield* finishWith(id, "abc1")).toMatchObject(REFUSED);
        expect(yield* storedSets).toEqual([{ ref: "chunk-a", hash: null }]);
      }),
  );
});
