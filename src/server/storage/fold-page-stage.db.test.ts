import { PgClient } from "@effect/sql-pg";
import { expect, layer } from "@effect/vitest";
import { Effect, Exit, Layer } from "effect";

import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { commitPage } from "../testing/commit-page.ts";
import {
  at,
  event,
  later,
  pages,
  position,
  resetFold,
} from "../testing/fold-pages.ts";
import { FoldPageStats } from "./fold-telemetry.ts";

const exception = (index: number, actor: string, frames: readonly object[]) =>
  event(index, "$exception", actor, {
    $exception_list: [
      {
        type: "Error",
        value: `boom ${index}`,
        stacktrace: { type: "raw", frames },
      },
    ],
  });
const resolvedFrame = (chunk: string) => ({
  platform: "web:javascript",
  filename: "https://shop.test/assets/checkout.js",
  lineno: 1,
  colno: 2,
  chunk_id: chunk,
  resolved: true,
});

const FOLD_FUNCTIONS = [
  "openhawk_fold_page(jsonb)",
  "openhawk_fold_project(bigint, jsonb, jsonb, jsonb, text)",
  "openhawk_note_arrivals(bigint, timestamptz)",
  "openhawk_apply_ops(jsonb, jsonb[], integer)",
];

layer(Layer.merge(adminLayer, WebCryptoLayer), { excludeTestServices: true })(
  "openhawk_fold_page on the 342bad7a stage",
  (it) => {
    it.effect(
      "marks the symbol sets of claimed exceptions used, at most once a day, at the latest such receipt",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const fresh = new Date(Date.parse(at) - 3_600_000).toISOString();
          const stale = new Date(Date.parse(at) - 25 * 3_600_000).toISOString();
          yield* sql`insert into error_tracking_symbol_sets
            (project_id, ref, storage_key, last_used) values
            (1, 'chunk-new', 'k1', null),
            (1, 'chunk-fresh', 'k2', ${fresh}::timestamptz),
            (1, 'chunk-stale', 'k3', ${stale}::timestamptz),
            (1, 'chunk-fenced', 'k4', null),
            (1, 'chunk-unresolved', 'k5', null)`;
          yield* sql`insert into basin_erasure(project_id, distinct_id, cutoff_received_at)
            values (1, 'erased', ${later}::timestamptz)`;
          const commit = pages(sql);
          expect(
            yield* commit([
              exception(1, "ann", [
                resolvedFrame("chunk-new"),
                resolvedFrame("chunk-fresh"),
                { ...resolvedFrame("chunk-unresolved"), resolved: false },
              ]),
              {
                ...exception(2, "bob", [resolvedFrame("chunk-stale")]),
                received_at: later,
              },
              exception(3, "erased", [resolvedFrame("chunk-fenced")]),
            ]),
          ).toBe(true);
          const used = yield* sql<{ ref: string; used: string | null }>`
            select ref, to_char(last_used at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as used
            from error_tracking_symbol_sets order by ref`;
          expect(
            Object.fromEntries(used.map((row) => [row.ref, row.used])),
          ).toEqual({
            "chunk-fenced": null,
            "chunk-fresh": new Date(fresh).toISOString(),
            "chunk-new": later,
            "chunk-stale": later,
            "chunk-unresolved": null,
          });
          yield* sql`update error_tracking_symbol_sets set last_used = null`;
          expect(
            yield* commit([exception(1, "ann", [resolvedFrame("chunk-new")])]),
          ).toBe(true);
          expect(
            yield* sql`select count(*)::int as count from error_tracking_symbol_sets where last_used is not null`,
          ).toEqual([{ count: 0 }]);
        }),
    );

    it.effect(
      "counts every page call, cursor races included, in the fold_page report",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const stats = new FoldPageStats();
          const page = { next: position(1), rows: [event(1, "click", "cy")] };
          expect(yield* commitPage(sql, null, page, stats)).toBe(true);
          expect(yield* commitPage(sql, null, page, stats)).toBe(false);
          expect(
            yield* commitPage(
              sql,
              position(1),
              { next: position(2), rows: [event(2, "click", "cy")] },
              stats,
            ),
          ).toBe(true);
          expect(stats.report()).toMatchObject({
            function: "openhawk_fold_page",
            calls: 3,
            pages: 2,
            cas_lost: 1,
            failed: 0,
          });
        }),
    );

    it.effect(
      "fails the page, with no client-side fallback, when the function is missing or not executable",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const stats = new FoldPageStats();
          const page = { next: position(1), rows: [event(1, "click", "dee")] };
          const missing = yield* Effect.exit(
            sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`drop function openhawk_fold_page(jsonb)`;
                return yield* commitPage(sql, null, page, stats);
              }),
            ),
          );
          expect(Exit.isFailure(missing)).toBe(true);
          const denied = yield* Effect.exit(
            sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`create role openhawk_fold_noexec nologin`;
                yield* sql`grant usage on schema public to openhawk_fold_noexec`;
                yield* sql`grant select, insert, update, delete on all tables in schema public to openhawk_fold_noexec`;
                yield* sql`set local role openhawk_fold_noexec`;
                return yield* commitPage(sql, null, page, stats);
              }),
            ),
          );
          expect(Exit.isFailure(denied)).toBe(true);
          expect(stats.report()).toMatchObject({
            calls: 2,
            pages: 0,
            failed: 2,
            errors: { "42883": 1, "42501": 1 },
          });
          expect(
            yield* sql`select count(*)::int as count from basin_cursor`,
          ).toEqual([{ count: 0 }]);
          for (const signature of FOLD_FUNCTIONS) {
            expect(
              yield* sql<{ invoker: boolean; public: boolean }>`
                select not p.prosecdef as invoker,
                  has_function_privilege('public', p.oid, 'execute') as public
                from pg_proc p where p.oid = ${signature}::regprocedure`,
            ).toEqual([{ invoker: true, public: false }]);
          }
        }),
    );
  },
);
