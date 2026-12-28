import { expect, layer } from "@effect/vitest";
import { Deferred, Duration, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { call, testApp } from "../testing/app.ts";
import { adjustWhenSleeping } from "../testing/clock.ts";
import {
  actorSnapshot,
  bytes,
  date,
  item,
  setup,
  token,
} from "../testing/pipeline-sink.fixtures.ts";
import { MAX_STREAM_ROW_BYTES } from "./stream-record.ts";

const batchEvent = (index: number, name: string, properties: object) => ({
  uuid: `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`,
  event: name,
  properties: { token, distinct_id: "customer-1", ...properties },
});

const sessionSnapshot = (session: string) => ({
  ...item,
  event: "$snapshot",
  properties: {
    $session_id: session,
    $snapshot_data: [{ timestamp: Date.parse(date), payload: "PRIVATE" }],
  },
});

layer(testApp)((it) => {
  it.effect(
    "reads authority again once the token cache expires and preserves profile, group and issue inputs",
    () =>
      Effect.gen(function* () {
        const { sink, pages, state, statements } = setup();
        yield* sink.write([
          item,
          {
            ...item,
            event: "$identify",
            properties: { $anon_distinct_id: "abc" },
          },
          {
            ...item,
            event: "$groupidentify",
            properties: {
              $group_type: "company",
              $group_key: "acme",
              $group_set: { plan: "pro" },
            },
          },
          { ...item, event: "$exception" },
        ]);
        state.active = false;
        yield* TestClock.adjust(Duration.millis(30_000));
        yield* sink.write([item]);
        expect(statements).toHaveLength(2);
        for (const sql of statements) {
          expect(sql).toMatch(
            /^select .*id[\s\S]*from projects[\s\S]*deleting_at is null$/u,
          );
        }
        expect(pages).toHaveLength(1);
        expect(pages[0]?.map((row) => row.request_index)).toEqual([0, 1, 2, 3]);
        expect(pages[0]?.[0]?.properties).toBe(
          JSON.stringify({ $set: { email: "test" } }),
        );
        expect(pages[0]?.[1]?.properties).toContain("abc");
        expect(pages[0]?.[2]?.properties).toContain("acme");
        expect(pages[0]?.[3]?.fingerprint).toBeTruthy();
        expect(pages[0]?.[3]?.properties).not.toContain("email");
      }),
  );

  it.effect("rejects invalid batches before sending", () =>
    Effect.gen(function* () {
      const { sink, pages } = setup();
      for (const patch of [
        { timestamp: "0000-01-01T00:00:00.000Z" },
        { properties: { bad: "\uD800" } },
      ]) {
        const result = yield* Effect.flip(
          sink.write([item, { ...item, ...patch }]),
        );
        expect(result.cause).toMatchObject({ status: 400 });
      }
      expect(pages).toEqual([]);
    }),
  );

  it.effect("keeps an SDK's rate limit warning out of the events", () =>
    Effect.gen(function* test() {
      const target = setup();
      yield* target.sink.write([
        { ...item, event: "$$client_ingestion_warning" },
        item,
      ]);
      expect(target.pages.flat().map(({ event }) => event)).toEqual(["signup"]);
    }),
  );

  it.effect("does not acknowledge a partially sent batch", () =>
    Effect.gen(function* () {
      const { sink, pages, state } = setup();
      state.failAt = 2;
      const large = { ...item, properties: { data: "x".repeat(500_000) } };
      const error = yield* Effect.flip(sink.write([large, large]));
      expect(error.cause).toMatchObject({ status: 503 });
      expect(pages.map((page) => page.length)).toEqual([1, 1]);
    }),
  );

  it.effect("stages bytes and only forwards recording metadata", () =>
    Effect.gen(function* () {
      const { sink, pages, bucket } = setup();
      const snapshot = {
        ...item,
        event: "$snapshot",
        properties: {
          $session_id: "demo",
          $snapshot_data: [
            { timestamp: Date.parse(date), payload: "RAW-ONLY" },
          ],
        },
      };
      yield* Effect.flip(
        sink.write(
          [{ ...snapshot, uuid: "00000000-0000-0000-0000-000000000000" }],
          { replay: true },
        ),
      );
      expect(bucket.objects.size).toBe(0);
      yield* sink.write([snapshot], { replay: true });
      expect(bucket.objects.size).toBe(1);
      expect(pages[0]?.[0]).toMatchObject({
        event: "$recording_info",
        kind: "recording",
        session_id: "demo",
      });
      expect(JSON.stringify(pages)).not.toContain("RAW-ONLY");
      bucket.control.failing = true;
      yield* Effect.flip(sink.write([snapshot], { replay: true }));
      expect(pages).toHaveLength(1);
    }),
  );

  it.effect(
    "records a session whose upload outlasts the capture deadline",
    () =>
      Effect.gen(function* () {
        const uploading = yield* Deferred.make<void>();
        const { sink, pages, bucket } = setup(
          [],
          Effect.andThen(
            Deferred.done(uploading, Exit.void),
            Effect.sleep("10 seconds"),
          ),
        );
        const written = yield* Effect.forkChild(
          sink.write([sessionSnapshot("slow")], { replay: true }),
        );
        yield* Deferred.await(uploading);
        yield* adjustWhenSleeping("10 seconds");
        yield* Fiber.join(written);
        expect(bucket.objects.size).toBe(1);
        expect(pages.flat().map((row) => row.session_id)).toEqual(["slow"]);
      }),
  );

  it.effect("answers 503 on an unresolved send at the real HTTP route", () =>
    Effect.gen(function* () {
      const { sink, state } = setup();
      state.failAt = 1;
      const answer = yield* call(
        "/e/",
        {
          method: "POST",
          body: JSON.stringify({
            event: "signup",
            properties: { token, distinct_id: "u" },
          }),
        },
        { sink },
      );
      expect(answer.status).toBe(503);
    }),
  );

  it.effect("routes legacy batches and replay to separate stream kinds", () =>
    Effect.gen(function* () {
      const { sink, pages, bucket } = setup();
      const post = (path: string, body: object) =>
        call(path, { method: "POST", body: JSON.stringify(body) }, { sink });
      expect(
        (yield* post("/batch/", {
          api_key: token,
          batch: [
            batchEvent(1, "$identify", {
              $anon_distinct_id: "anon-1",
              $set: { plan: "pro" },
            }),
            batchEvent(2, "$groupidentify", {
              $group_type: "company",
              $group_key: "acme",
              $group_set: { size: 7 },
            }),
            batchEvent(3, "$exception", {
              $exception_list: [{ type: "Error", value: "synthetic" }],
            }),
          ],
        })).status,
      ).toBe(200);
      expect(
        (yield* post(
          "/s/",
          batchEvent(4, "$snapshot", {
            $session_id: "session-1",
            $snapshot_data: [{ timestamp: Date.now(), data: "raw-only" }],
          }),
        )).status,
      ).toBe(200);
      expect(pages.flat().map((row) => row.event)).toEqual([
        "$identify",
        "$groupidentify",
        "$exception",
        "$recording_info",
      ]);
      expect(pages[0]?.[0]?.properties).toContain("pro");
      expect(bucket.objects.size).toBe(1);
    }),
  );
});

layer(testApp)((it) => {
  it.effect(
    "v1 reads the token once and keeps group data in the source JSON",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(date));
        const { sink, pages, statements } = setup();
        const reply = yield* call(
          "/i/v1/analytics/events",
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              "user-agent": "posthog-node/6.8.3",
              "posthog-sdk-info": "posthog-node/6.8.3",
              "posthog-attempt": "1",
              "posthog-request-id": "0193f6d2-7c1e-7000-8000-0000000000ff",
              "posthog-request-timestamp": date,
            },
            body: JSON.stringify({
              created_at: date,
              batch: [
                {
                  uuid: item.uuid,
                  event: "page",
                  timestamp: date,
                  options: {},
                  distinct_id: "actor",
                  properties: {
                    $groups: { org: "acme", unknown: "other" },
                    $group_0: "forged",
                    plan: "paid",
                    $is_identified: "true",
                  },
                },
              ],
            }),
          },
          { sink },
        );
        expect(reply.status).toBe(200);
        expect(statements).toHaveLength(1);
        expect(JSON.parse(pages[0]?.[0]?.properties ?? "")).toMatchObject({
          $groups: { org: "acme", unknown: "other" },
          $is_identified: "true",
          $lib: "posthog-node",
        });
      }),
  );

  it.effect(
    "a 460 KB pathname stays in source JSON without a second copy",
    () =>
      Effect.gen(function* () {
        const { sink, pages } = setup();
        const properties = { $pathname: "x".repeat(460_000), plan: "paid" };
        yield* sink.write([{ ...item, properties }]);
        expect(pages.map((page) => page.length)).toEqual([1]);
        expect(pages[0]?.[0]).toMatchObject({
          properties: JSON.stringify(properties),
        });
        expect(pages[0]?.[0]).not.toHaveProperty("pathname");
      }),
  );

  it.effect(
    "keeps the person flag at the row limit and refuses a row one byte over it",
    () =>
      Effect.gen(function* () {
        const { sink, pages } = setup();
        const properties = {
          $host: "h".repeat(1600),
          $pathname: "😀".repeat(400),
          plan: "p".repeat(1600),
          padding: "",
        };
        const original = {
          project_id: 42,
          uuid: item.uuid,
          event: item.event,
          distinct_id: item.distinctId,
          properties: JSON.stringify(properties),
          timestamp: item.timestamp,
          received_at: item.receivedAt,
          session_id: null,
          fingerprint: null,
          kind: "event",
          request_index: 0,
          process_person: true,
        };
        const space = MAX_STREAM_ROW_BYTES + 2 - bytes([original]);
        const full = { ...properties, padding: "a".repeat(space) };
        const said = { ...full, $process_person_profile: true };
        yield* sink.write([{ ...item, properties: said }]);
        expect(pages.map((page) => page.length)).toEqual([1]);
        expect(bytes(pages[0])).toBe(MAX_STREAM_ROW_BYTES + 2);
        expect(pages[0]?.[0]).toEqual({
          ...original,
          properties: JSON.stringify(full),
        });
        const err = yield* Effect.flip(
          sink.write([
            item,
            { ...item, properties: { ...said, padding: `${full.padding}x` } },
          ]),
        );
        expect(err.cause).toMatchObject({ status: 413 });
        expect(pages[1]?.map((row) => row.request_index)).toEqual([0]);
      }),
  );

  it.effect(
    "suppresses retired bytes but emits cleanup for lost replies and keeps fresh siblings",
    () =>
      Effect.gen(function* () {
        const { sink, pages, bucket, statements } = setup(["retired"]);
        yield* sink.write(
          [sessionSnapshot("retired"), sessionSnapshot("alive"), item],
          {
            replay: true,
          },
        );
        expect(statements).toHaveLength(1);
        expect([...bucket.objects.keys()]).toEqual([
          expect.stringContaining("/s/alive/"),
        ]);
        expect(pages[0]?.map((row) => row.event)).toEqual([
          "$recording_info",
          "$recording_info",
          "signup",
        ]);
        expect(pages[0]?.[0]).toMatchObject({
          session_id: "retired",
          properties: '{"cleanup":true}',
          distinct_id: "$cleanup",
        });
        expect(pages[0]?.[1]?.session_id).toBe("alive");
        expect(JSON.stringify(pages)).not.toContain("PRIVATE");
      }),
  );

  it.effect(
    "keeps a recording whose actor changes mid-batch under the first actor",
    () =>
      Effect.gen(function* () {
        const { sink, pages, bucket } = setup();
        yield* sink.write(
          [
            actorSnapshot("anon", "0193f6d2-7c1e-7000-8000-000000000011"),
            actorSnapshot("user", "0193f6d2-7c1e-7000-8000-000000000012"),
          ],
          { replay: true },
        );
        const rows = pages.flat();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          kind: "recording",
          session_id: "switch",
          distinct_id: "anon",
        });
        const stored = [...bucket.objects.keys()];
        expect(stored).toEqual([expect.stringContaining("/s/switch/")]);
      }),
  );
});
