import { expect } from "@effect/vitest";
import { Effect, Record } from "effect";

import { MAX_SYMBOL_DATA_BYTES } from "../server/errors/symbol-data.ts";
import { ORIGIN } from "../server/testing/app.ts";
import { onEachDatabase, portableSql } from "../server/testing/databases.ts";
import {
  BASE,
  bucket,
  check,
  cleanUp,
  field,
  lastUsedHoursAgo,
  OTHER_KEY,
  post,
  put,
  release,
  secondsSinceUsed,
  seedShop,
  send,
  startOne,
  storedSets,
  UPLOAD,
  uploadOne,
} from "../server/testing/symbol-sets.ts";

onEachDatabase("SymbolSets uploads", (it) => {
  it.effect("asks for every chunk it doesn't have", () =>
    Effect.gen(function* test() {
      yield* seedShop;
      expect(
        yield* check({
          symbol_sets: [
            { chunk_id: "a", content_hash: "1" },
            { chunk_id: "b", content_hash: "2" },
          ],
        }),
      ).toEqual({ status: 200, body: { chunk_ids_to_upload: ["a", "b"] } });
    }),
  );

  it.effect(
    "hands out an upload URL on OpenHawk, and stores the upload in the project's prefix",
    () =>
      Effect.gen(function* test() {
        yield* seedShop;
        const started = yield* startOne("chunk-a");
        expect(started.putUrl).toMatch(
          new RegExp(
            `^${ORIGIN}/api/projects/1/error_tracking/symbol_sets/${started.id}/upload\\?token=[\\w-]{43}$`,
            "u",
          ),
        );
        expect((yield* put(started.putUrl, UPLOAD)).status).toBe(200);
        expect(
          [...bucket.objects.keys()].map((key) =>
            key.replace(/[\da-f-]{36}\.abc1$/u, "*"),
          ),
        ).toEqual(["p/1/symbol-sets/*"]);
        expect([...bucket.objects.values()][0]).toEqual(UPLOAD);
        expect(yield* storedSets).toEqual([{ ref: "chunk-a", hash: null }]);
      }),
  );

  it.effect(
    "marks the symbol set uploaded once the CLI finishes, and then skips it",
    () =>
      Effect.gen(function* test() {
        yield* seedShop;
        yield* uploadOne("chunk-a");
        expect(yield* storedSets).toEqual([{ ref: "chunk-a", hash: "abc1" }]);
        expect(
          yield* check({
            symbol_sets: [{ chunk_id: "chunk-a", content_hash: "abc1" }],
          }),
        ).toMatchObject({ body: { chunk_ids_to_upload: [] } });
      }),
  );

  it.effect(
    "refuses an upload URL with a wrong token, after it was used, or for another project",
    () =>
      Effect.gen(function* test() {
        yield* seedShop;
        const started = yield* startOne("chunk-a");
        const wrong = started.putUrl.replace(/token=.*/u, "token=guess");
        expect((yield* put(wrong, UPLOAD)).status).toBe(403);
        const elsewhere = started.putUrl.replace(
          "/projects/1/",
          "/projects/2/",
        );
        expect((yield* put(elsewhere, UPLOAD)).status).toBe(403);
        const current = started.putUrl.replace(
          "/projects/1/",
          "/projects/@current/",
        );
        expect((yield* put(current, UPLOAD)).status).toBe(403);
        expect((yield* put(started.putUrl, UPLOAD)).status).toBe(200);
        yield* post("/symbol_sets/bulk_finish_upload", {
          content_hashes: { [started.id]: "abc1" },
        });
        expect((yield* put(started.putUrl, UPLOAD)).status).toBe(403);
      }),
  );

  it.effect("refuses an upload URL once it has expired", () =>
    Effect.gen(function* test() {
      yield* seedShop;
      const started = yield* startOne("chunk-a");
      yield* portableSql(
        `update error_tracking_symbol_sets
            set upload_expires_at = '${new Date(Date.now() - 1000).toISOString()}'`,
      );
      expect((yield* put(started.putUrl, UPLOAD)).status).toBe(403);
    }),
  );

  it.effect(
    "refuses an upload whose size differs from what the CLI declared",
    () =>
      Effect.gen(function* test() {
        yield* seedShop;
        const started = yield* startOne("chunk-a");
        expect((yield* put(started.putUrl, UPLOAD.subarray(1))).status).toBe(
          400,
        );
      }),
  );

  it.effect(
    "refuses a symbol set the symbolicator can't index before any bytes are sent",
    () =>
      Effect.gen(function* test() {
        yield* seedShop;
        expect(
          yield* post("/symbol_sets/bulk_start_upload", {
            symbol_sets: [
              {
                chunk_id: "big",
                content_length: MAX_SYMBOL_DATA_BYTES + 1,
              },
            ],
          }),
        ).toMatchObject({ status: 400, body: { code: "file_too_large" } });
        expect(
          yield* post("/symbol_sets/bulk_start_upload", {
            symbol_sets: [{ chunk_id: "neg", content_length: -1 }],
          }),
        ).toMatchObject({
          status: 400,
          body: { code: "invalid_content_length" },
        });
        expect(yield* storedSets).toEqual([]);
      }),
  );

  it.effect("refuses an upload body over the indexable size", () =>
    Effect.gen(function* test() {
      yield* seedShop;
      const started = yield* startOne("chunk-a", { content_length: null });
      expect(
        (yield* put(started.putUrl, new Uint8Array(MAX_SYMBOL_DATA_BYTES + 1)))
          .status,
      ).toBe(413);
      expect(bucket.objects.size).toBe(0);
    }),
  );

  it.effect(
    "won't finish a symbol set that was never uploaded, or one it doesn't know",
    () =>
      Effect.gen(function* test() {
        yield* seedShop;
        const started = yield* startOne("chunk-a");
        expect(
          yield* post("/symbol_sets/bulk_finish_upload", {
            content_hashes: { [started.id]: "abc1" },
          }),
        ).toMatchObject({ status: 400, body: { code: "file_not_found" } });
        expect(
          yield* post("/symbol_sets/bulk_finish_upload", {
            content_hashes: { "0193f6d2-7c1e-7000-8000-000000000000": "a" },
          }),
        ).toMatchObject({
          status: 400,
          body: { code: "symbol_set_not_found" },
        });
      }),
  );

  it.effect(
    "finishes nothing when asked for more symbol sets than one request takes",
    () =>
      Effect.gen(function* test() {
        yield* seedShop;
        const started = yield* startOne("chunk-a");
        expect((yield* put(started.putUrl, UPLOAD)).status).toBe(200);
        const others = Record.fromIterableWith(
          Array.from({ length: 1000 }, (_unused, index) => index),
          (index) => [
            `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`,
            "a",
          ],
        );
        expect(
          yield* post("/symbol_sets/bulk_finish_upload", {
            content_hashes: {
              [started.id]: "abc1",
              ...others,
            },
          }),
        ).toMatchObject({ status: 400, body: { code: "invalid_input" } });
        expect(yield* storedSets).toEqual([{ ref: "chunk-a", hash: null }]);
      }),
  );

  it.effect(
    "reports changed content as a conflict, unless told to skip or overwrite it",
    () =>
      Effect.gen(function* test() {
        yield* seedShop;
        yield* uploadOne("chunk-a");
        const changed = {
          symbol_sets: [{ chunk_id: "chunk-a", content_hash: "abc2" }],
        };
        expect(yield* check(changed)).toMatchObject({
          status: 400,
          body: { code: "content_hash_mismatch" },
        });
        expect(
          yield* check({ ...changed, skip_on_conflict: true }),
        ).toMatchObject({ body: { chunk_ids_to_upload: [] } });
        expect(yield* check({ ...changed, force: true })).toMatchObject({
          body: { chunk_ids_to_upload: ["chunk-a"] },
        });
      }),
  );

  it.effect(
    "keeps serving the old file while a forced replacement uploads, and deletes it after finish, however often that fails",
    () =>
      Effect.gen(function* test() {
        yield* seedShop;
        const first = yield* uploadOne("chunk-a");
        const [oldKey = ""] = [...bucket.objects.keys()];
        const again = yield* startOne(
          "chunk-a",
          { content_hash: "abc2" },
          { force: true },
        );
        expect(again.id).toBe(first.id);
        expect(bucket.objects.has(oldKey)).toBe(true);
        expect(yield* storedSets).toEqual([{ ref: "chunk-a", hash: "abc1" }]);

        expect((yield* put(again.putUrl, UPLOAD)).status).toBe(200);
        const pendingKey = [...bucket.objects.keys()].find(
          (key) => key !== oldKey,
        );
        bucket.control.deletesLeft = 0;
        const retried = yield* startOne(
          "chunk-a",
          { content_hash: "abc2" },
          { force: true },
        );
        expect(bucket.objects.has(oldKey)).toBe(true);

        expect((yield* put(retried.putUrl, UPLOAD)).status).toBe(200);
        const finished = yield* post("/symbol_sets/bulk_finish_upload", {
          content_hashes: { [retried.id]: "abc2" },
        });
        expect(finished.status).toBe(200);
        yield* Effect.exit(cleanUp);
        expect(bucket.objects.has(oldKey)).toBe(true);
        bucket.control.deletesLeft = Number.POSITIVE_INFINITY;
        yield* cleanUp;
        expect(bucket.objects.has(pendingKey ?? "")).toBe(false);
        expect(bucket.objects.has(oldKey)).toBe(false);
        expect(bucket.objects.size).toBe(1);
        expect(yield* storedSets).toEqual([{ ref: "chunk-a", hash: "abc2" }]);
        const [stored] = yield* portableSql(
          "select storage_key as key, pending_key as pending, cast(content_length as text) as length from error_tracking_symbol_sets",
        );
        expect(stored).toEqual({
          key: [...bucket.objects.keys()][0],
          pending: null,
          length: String(UPLOAD.length),
        });
      }),
  );
});

onEachDatabase("SymbolSets releases and use", (it) => {
  it.effect(
    "binds a symbol set to one release, and refuses to move it to another",
    () =>
      Effect.gen(function* test() {
        yield* seedShop;
        const one = yield* release("one");
        const two = yield* release("two");
        yield* startOne("chunk-a", { release_id: one });
        expect(
          yield* check({
            symbol_sets: [
              {
                chunk_id: "chunk-a",
                content_hash: "abc1",
                release_id: two,
              },
            ],
          }),
        ).toMatchObject({
          status: 400,
          body: { code: "release_id_mismatch" },
        });
        expect(
          yield* check({
            symbol_sets: [{ chunk_id: "x", release_id: "not-a-uuid" }],
          }),
        ).toMatchObject({
          status: 400,
          body: { code: "invalid_release_id" },
        });
      }),
  );

  it.effect("refuses duplicate chunk ids in one request", () =>
    Effect.gen(function* test() {
      yield* seedShop;
      expect(
        yield* check({
          symbol_sets: [{ chunk_id: "a" }, { chunk_id: "a" }],
        }),
      ).toMatchObject({ status: 400, body: { code: "invalid_chunk_ids" } });
    }),
  );

  it.effect("keeps each project's symbol sets apart", () =>
    Effect.gen(function* test() {
      yield* seedShop;
      yield* uploadOne("chunk-a");
      const sets = {
        symbol_sets: [{ chunk_id: "chunk-a", content_hash: "abc1" }],
      };
      expect(
        yield* post("/symbol_sets/bulk_check_upload", sets, OTHER_KEY),
      ).toMatchObject({ status: 403 });
      const other = yield* send(
        "/api/projects/2/error_tracking/symbol_sets/bulk_check_upload",
        {
          method: "POST",
          headers: { authorization: `Bearer ${OTHER_KEY}` },
          body: JSON.stringify(sets),
        },
      );
      expect(other.body).toEqual({ chunk_ids_to_upload: ["chunk-a"] });
    }),
  );

  it.effect(
    "marks every symbol set a check or start names as used, even ones it needn't upload, at most once a day",
    () =>
      Effect.gen(function* test() {
        yield* seedShop;
        yield* uploadOne("chunk-a");
        yield* lastUsedHoursAgo(240);
        const named = {
          symbol_sets: [
            { chunk_id: "chunk-a", content_hash: "abc1" },
            { chunk_id: "chunk-b", content_hash: "abc2" },
          ],
        };
        expect((yield* check(named)).body).toEqual({
          chunk_ids_to_upload: ["chunk-b"],
        });
        expect(yield* secondsSinceUsed("chunk-a")).toBeLessThan(60);
        yield* lastUsedHoursAgo(240);
        const started = yield* post("/symbol_sets/bulk_start_upload", named);
        expect(field(field(started.body, "id_map"), "chunk-a")).toBe(undefined);
        expect(yield* secondsSinceUsed("chunk-a")).toBeLessThan(60);
        expect(yield* secondsSinceUsed("chunk-b")).toBeLessThan(60);
        yield* lastUsedHoursAgo(23);
        yield* check(named);
        expect(yield* secondsSinceUsed("chunk-a")).toBeGreaterThan(22 * 3600);
      }),
  );

  it.effect("needs an API key", () =>
    Effect.gen(function* test() {
      yield* seedShop;
      const reply = yield* send(`${BASE}/symbol_sets/bulk_check_upload`, {
        method: "POST",
        body: "{}",
      });
      expect(reply.status).toBe(401);
    }),
  );
});
