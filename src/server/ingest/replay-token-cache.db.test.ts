import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { pipelineEventSink } from "../storage/pipeline-sink.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { freshTokens } from "../testing/token-cache.ts";
import { tokenDigest } from "./project-tokens.ts";
import { TOKEN_CACHE_LIMITS, makeTokenCache } from "./token-authority.ts";

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const digestOf = (token: string) =>
  tokenDigest(token).pipe(Effect.provide(WebCryptoLayer));

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* query("truncate projects restart identity cascade");
    yield* query(
      "insert into projects (token, name) values ('phc_one', 'one'), ('phc_two', 'two')",
    );
    yield* query(
      "insert into replay_erasures (project_id, session_id) values (1, 'gone')",
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(adminLayer, { excludeTestServices: true })(
  "replay token cache on PostgreSQL",
  (it) => {
    it.effect(
      "the cold recording lookup returns the row and the erased subset",
      () =>
        Effect.gen(function* test() {
          const authority = Effect.runSync(makeTokenCache(TOKEN_CACHE_LIMITS));
          const found = yield* authority.readRecording(
            adminLayer,
            yield* digestOf("phc_one"),
            ["gone", "live"],
          );
          expect(found.row).toMatchObject({ id: 1, anonymizeIps: false });
          expect([...found.erased]).toEqual(["gone"]);
          const none = yield* authority.readRecording(
            adminLayer,
            yield* digestOf("phc_one"),
            [],
          );
          expect([...none.erased]).toEqual([]);
        }),
    );

    it.effect(
      "the erasure-only lookup answers new sessions for a cached row",
      () =>
        Effect.gen(function* test() {
          const authority = Effect.runSync(makeTokenCache(TOKEN_CACHE_LIMITS));
          const digest = yield* digestOf("phc_one");
          expect((yield* authority.read(adminLayer, digest))?.id).toBe(1);
          yield* query(
            "insert into replay_erasures (project_id, session_id) values (1, 'later'), (2, 'other')",
          );
          const found = yield* authority.readRecording(adminLayer, digest, [
            "gone",
            "later",
            "other",
            "fresh",
          ]);
          expect([...found.erased].toSorted()).toEqual(["gone", "later"]);
        }),
    );

    it.effect("unknown and deleting projects are denied", () =>
      Effect.gen(function* test() {
        const authority = Effect.runSync(makeTokenCache(TOKEN_CACHE_LIMITS));
        const unknown = yield* authority.readRecording(
          adminLayer,
          yield* digestOf("phc_nobody"),
          ["gone"],
        );
        expect(unknown.row).toBeNull();
        yield* query("update projects set deleting_at = now() where id = 2");
        const deleting = yield* authority.readRecording(
          adminLayer,
          yield* digestOf("phc_two"),
          ["x"],
        );
        expect(deleting.row).toBeNull();
      }),
    );

    it.effect(
      "end to end: replay writes stage a live session and only hint an erased one",
      () =>
        Effect.gen(function* test() {
          yield* query(
            `update projects set settings = settings || '{"session_recording_opt_in": true}'::jsonb where id = 1`,
          );
          const bucket = memoryBucket();
          const sent: StreamRecord[] = [];
          const pg = adminLayer;
          const sink = pipelineEventSink(
            { database: pg, tokens: freshTokens() },
            pipelineEventStream({
              send(rows) {
                sent.push(...rows);
                return Promise.resolve();
              },
            }),
            bucketReplayStore(bucket),
          );
          const date = new Date().toISOString();
          const snapshot = (session: string, seqNo: number) => ({
            event: "$snapshot",
            token: "phc_one",
            uuid: `0193f6d2-7c1e-7000-8000-${String(seqNo).padStart(12, "0")}`,
            timestamp: date,
            receivedAt: date,
            distinctId: "u",
            properties: {
              $session_id: session,
              $snapshot_data: [
                { timestamp: Date.parse(date), type: 3, data: { source: 1 } },
              ],
            },
          });
          yield* sink.write([snapshot("live", 1)], { replay: true });
          yield* sink.write([snapshot("gone", 2)], { replay: true });
          expect(bucket.objects.size).toBe(1);
          expect(sent.map((row) => [row.session_id, row.distinct_id])).toEqual([
            ["live", "u"],
            ["gone", "$cleanup"],
          ]);
          yield* query(
            "insert into replay_erasures (project_id, session_id) values (1, 'live')",
          );
          yield* sink.write([snapshot("live", 3)], { replay: true });
          expect(bucket.objects.size).toBe(2);
        }),
    );
  },
);
