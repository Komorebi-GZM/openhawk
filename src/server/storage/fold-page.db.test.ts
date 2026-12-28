import { PgClient } from "@effect/sql-pg";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import type { Sql } from "../../db/pg.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { at, event, later, pages, resetFold } from "../testing/fold-pages.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { stageReplay } from "../testing/stage-replay.ts";
import {
  block,
  during,
  sessionEnd,
  sessionStart,
} from "./fold-page.fixtures.ts";
import { blockRow } from "./fold-page.ts";
import { extractOps } from "./person-ops.ts";
import { bucketReplayStore } from "./replay-store.ts";
import { toSnapshotChunks } from "./snapshots.ts";
import type { StreamRecord } from "./stream-record.ts";
import type { RecordingInfo } from "./stream-replay.ts";

type Step = {
  readonly $set?: { readonly plan: unknown };
  readonly $set_once?: { readonly plan: unknown };
  readonly $unset?: readonly string[];
};

const sequential = (start: unknown, history: readonly Step[]) => {
  let value = start;
  for (const step of history) {
    const present = value !== undefined;
    if (!present && step.$set_once !== undefined) {
      value = step.$set_once.plan;
    }
    if (step.$set !== undefined) {
      value = step.$set.plan;
    }
    if (present && step.$unset !== undefined) {
      value = undefined;
    }
  }
  return value;
};

const opsOf = (step: Step) => {
  const ops = extractOps("click", step);
  return { set: ops.set, set_once: ops.setOnce, unset: ops.unset };
};

const writeBlocks = (sql: Sql, chunks: readonly RecordingInfo[]) =>
  sql`select openhawk_fold_project(1, '[]', ${JSON.stringify(
    chunks.map((chunk, order) => ({
      pos: order,
      decoded: true,
      distinct_id: chunk.distinctId,
      received_at: at,
      ...blockRow(chunk),
    })),
  )}::jsonb, '[]', '')`;

layer(Layer.merge(adminLayer, WebCryptoLayer), { excludeTestServices: true })(
  "openhawk_fold_page",
  (it) => {
    it.effect(
      "applies $set, $set_once and $unset in event order for all 3-step histories, JSON null included",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          const menu: Step[] = [
            {},
            { $set: { plan: null } },
            { $set: { plan: 4 } },
            { $set_once: { plan: 5 } },
            { $unset: ["plan"] },
            { $unset: ["plan"], $set: { plan: 2 } },
            { $unset: ["plan"], $set_once: { plan: null } },
            { $set_once: { plan: 6 }, $set: { plan: 7 } },
          ];
          const cases = menu.flatMap((first) =>
            menu.flatMap((second) =>
              menu.flatMap((third) =>
                [undefined, null, 42].map((start) => ({
                  start: start === undefined ? {} : { plan: start },
                  history: [first, second, third].map((step) => opsOf(step)),
                  expected: sequential(start, [first, second, third]),
                })),
              ),
            ),
          );
          const results = yield* sql<{ props: Record<string, unknown> }>`
            select (select openhawk_apply_ops(item.value->'start', array_agg(step.value order by step.ordinality))
              from jsonb_array_elements(item.value->'history') with ordinality step) as props
            from jsonb_array_elements(${JSON.stringify(cases)}::jsonb) with ordinality item
            order by item.ordinality`;
          expect(results.map((row) => row.props["plan"])).toEqual(
            cases.map((item) => item.expected),
          );
        }),
    );

    it.effect(
      "applies many-key $unset ops per key in one call, keeping untouched keys",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          const ops = {
            set: { alpha: 1, gone: 2, fresh: null },
            set_once: { alpha: 9, keep: 9, beta: 3, fresh: 4 },
            unset: ["gone", "absent", "keep"],
          };
          const [row] = yield* sql<{ props: Record<string, unknown> }>`
            select openhawk_apply_ops(${JSON.stringify({ alpha: 0, gone: 0, keep: 0, other: 5 })}::jsonb,
              array[${JSON.stringify(ops)}::jsonb]) as props`;
          expect(row?.props).toEqual({
            alpha: 1,
            beta: 3,
            fresh: null,
            other: 5,
          });

          const count = 10_000;
          const keys = Array.from(
            { length: count },
            (_unused, index) => `k${index}`,
          );
          const start = Object.fromEntries(keys.map((key) => [key, 0]));
          const big = {
            set: { k0: 1, n0: 2 },
            set_once: { k1: 9, n1: 3 },
            unset: keys.filter((_unused, index) => index % 2 === 0),
          };
          const [result] = yield* sql<{
            size: number;
            k0: unknown;
            k1: unknown;
            k2: unknown;
            k3: unknown;
            n0: unknown;
            n1: unknown;
          }>`
            select (select count(*)::int from jsonb_object_keys(p)) as size,
              p->'k0' as k0, p->'k1' as k1, p->'k2' as k2, p->'k3' as k3,
              p->'n0' as n0, p->'n1' as n1
            from openhawk_apply_ops(${JSON.stringify(start)}::jsonb,
              array[${JSON.stringify(big)}::jsonb]) p`;
          expect(result).toEqual({
            size: count / 2 + 2,
            k0: null,
            k1: 0,
            k2: null,
            k3: 0,
            n0: 2,
            n1: 3,
          });
        }),
    );

    it.effect(
      "checks both ends of an alias, skips only the profile of a profile-fenced event, and drops expired events",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const commit = pages(sql);
          yield* sql`insert into basin_erasure(project_id,distinct_id,profiles_through) values (1,'alice',${at})`;
          const merge = event(1, "$identify", "bob", {
            $anon_distinct_id: "alice",
            $set: { plan: "paid" },
          });
          const click = event(2, "click", "bob", { $set: { seen: true } });
          expect(yield* commit([merge, click])).toBe(true);
          expect(
            yield* sql`select event, count::int from event_counts order by event`,
          ).toEqual([
            { event: "$identify", count: 1 },
            { event: "click", count: 1 },
          ]);
          expect(
            yield* sql`select d.distinct_id, p.properties->'plan' as plan, p.properties->'seen' as seen, p.is_identified
              from person_distinct_ids d join persons p on p.id = d.person_id`,
          ).toEqual([
            {
              distinct_id: "bob",
              plan: null,
              seen: true,
              is_identified: false,
            },
          ]);
          yield* sql`update basin_erasure set cutoff_received_at = ${at} where distinct_id = 'alice'`;
          const alias = event(3, "$create_alias", "bob", { alias: "alice" });
          yield* sql`insert into basin_retention(project_id, expired_before) values (1, ${later})`;
          expect(
            yield* commit([
              alias,
              { ...event(4, "click", "carol"), timestamp: later },
              event(5, "old", "dave"),
            ]),
          ).toBe(true);
          expect(
            yield* sql`select event, count::int from event_counts order by event`,
          ).toEqual([
            { event: "$identify", count: 1 },
            { event: "click", count: 2 },
          ]);
          expect(
            yield* sql`select count(*)::int as receipts from basin_receipts`,
          ).toEqual([{ receipts: 5 }]);
        }),
    );

    it.effect(
      "retires recordings at the fence boundary, credits duplicates once and reopens cleanup on a late block",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const commit = pages(sql);
          const chunks = toSnapshotChunks(
            [
              {
                token: "token",
                uuid: "0193f6d2-7c1e-7000-8000-00000000000a",
                event: "$snapshot",
                distinctId: "actor",
                timestamp: at,
                receivedAt: at,
                properties: {
                  $session_id: "s1",
                  $snapshot_data: [{ timestamp: Date.parse(at), data: "x" }],
                },
              },
            ],
            new Map([["token", 1]]),
          );
          const [info] = yield* stageReplay(
            bucketReplayStore(memoryBucket()),
            chunks,
          );
          if (!info) {
            return yield* Effect.die(new Error("Missing recording"));
          }
          const row: StreamRecord = {
            kind: "recording",
            project_id: 1,
            session_id: "s1",
            uuid: info.uuid,
            event: "$recording_info",
            properties: JSON.stringify(info),
            timestamp: at,
            received_at: at,
            request_index: 0,
            distinct_id: "actor",
          };
          expect(yield* commit([row, row])).toBe(true);
          expect(yield* commit([row])).toBe(true);
          expect(
            yield* sql`select b.object_key as key from session_recordings r join session_recording_blocks b using (project_id, session_id)`,
          ).toEqual([{ key: info.objectKey }]);
          expect(yield* sql`select * from project_arrivals`).toEqual([]);
          yield* sql`insert into basin_erasure(project_id,distinct_id,recordings_through) values (1,'actor',${at})`;
          expect(yield* commit([row, event(1, "click", "actor")])).toBe(true);
          expect(yield* commit([row])).toBe(true);
          expect(yield* sql`select * from session_recordings`).toEqual([]);
          expect(
            yield* sql`select generation, erased_at is null as pending from replay_erasures`,
          ).toEqual([{ generation: 1, pending: true }]);
          expect(
            yield* sql`select event, count::int from event_counts`,
          ).toEqual([{ event: "click", count: 1 }]);
          yield* sql`update replay_erasures set erased_at = now()`;
          expect(yield* commit([{ ...row, received_at: later }])).toBe(true);
          expect(yield* sql`select * from session_recording_blocks`).toEqual(
            [],
          );
          expect(
            yield* sql`select generation, erased_at is null as pending from replay_erasures`,
          ).toEqual([{ generation: 2, pending: true }]);
          return yield* Effect.void;
        }),
    );

    it.effect(
      "stores and credits the first input copy of each block, and keeps the first actor and widest window",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const stored = block(9, "stored", 0, 2000);
          yield* writeBlocks(sql, [stored]);
          const first = block(1, "first", 2000, 5000);
          const filler = Array.from({ length: 40 }, (_unused, index) =>
            block(100 + index, `filler-${index}`, 1000, 2000),
          );
          yield* writeBlocks(sql, [
            first,
            ...filler,
            during({ ...stored, objectKey: "retry" }, { sessionFirstMs: 0 }),
            block(1, "other-range", 4000, 70_000),
            { ...first, objectKey: "same-range" },
            during(
              { ...first, objectKey: "same-range-wider" },
              { sessionFirstMs: 0 },
            ),
          ]);
          const keys = yield* sql<{ uuid: string; objectKey: string }>`
            select uuid::text as uuid, object_key as "objectKey"
            from session_recording_blocks where uuid in (${first.uuid}, ${stored.uuid})`;
          expect(
            Object.fromEntries(keys.map((row) => [row.uuid, row.objectKey])),
          ).toEqual({ [first.uuid]: "first", [stored.uuid]: "stored" });
          expect(
            yield* sql`select (extract(epoch from first_timestamp) * 1000)::bigint::text as first,
              (extract(epoch from last_timestamp) * 1000)::bigint::text as last
              from session_recordings`,
          ).toEqual([
            {
              first: String(sessionStart(first)),
              last: String(sessionEnd(first)),
            },
          ]);
          yield* writeBlocks(sql, [
            { ...block(201, "a", 0, 10), sessionId: "s2" },
            { ...block(202, "b", 0, 9000), sessionId: "s2", distinctId: "u2" },
          ]);
          expect(
            yield* sql`select distinct_id,
              (extract(epoch from last_timestamp - first_timestamp) * 1000)::int as window
              from session_recordings where session_id = 's2'`,
          ).toEqual([{ distinct_id: "actor", window: 18_000 }]);
        }),
    );

    it.effect(
      "allocates five group type slots in first-seen order and drops the sixth type's groups",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          yield* sql`insert into group_type_mappings(project_id,group_type_index,group_type,created_at) values (1,1,'known',${at})`;
          const rows = ["f", "b", "known", "d", "a", "e", "c"].map(
            (type, index) =>
              event(index + 1, "$groupidentify", `u${index}`, {
                $group_type: type,
                $group_key: `${type}-1`,
                $group_set: { seats: index },
                $groups: { [type]: `${type}-1` },
              }),
          );
          rows.push(
            event(9, "$groupidentify", "u9", {
              $group_type: "f",
              $group_key: "f-1",
              $group_set: { seats: 9, later: true },
            }),
          );
          expect(yield* pages(sql)(rows)).toBe(true);
          expect(
            yield* sql`select group_type, group_type_index from group_type_mappings order by group_type_index`,
          ).toEqual([
            { group_type: "f", group_type_index: 0 },
            { group_type: "known", group_type_index: 1 },
            { group_type: "b", group_type_index: 2 },
            { group_type: "d", group_type_index: 3 },
            { group_type: "a", group_type_index: 4 },
          ]);
          expect(
            yield* sql`select group_key, group_properties from groups order by group_type_index`,
          ).toEqual([
            { group_key: "f-1", group_properties: { seats: 9, later: true } },
            { group_key: "known-1", group_properties: { seats: 2 } },
            { group_key: "b-1", group_properties: { seats: 1 } },
            { group_key: "d-1", group_properties: { seats: 3 } },
            { group_key: "a-1", group_properties: { seats: 4 } },
          ]);
        }),
    );
  },
);
