import { expect } from "@effect/vitest";
import { Effect } from "effect";

import type { Fold } from "../fold/fold.ts";
import { IdentityLog } from "../identity-log/identity-log.ts";
import { publishIdentityBuild } from "../server/storage/identity-publisher.ts";
import { onEachDatabase, portableSql } from "../server/testing/databases.ts";
import { event } from "../server/testing/fold-pages.ts";
import {
  capture,
  eraseEvents,
  publisher,
  readLake,
  startWithMergedPeople,
  visits,
  withWriter,
} from "../server/testing/identity-lake.ts";
import { addProject } from "../server/testing/projects.ts";
import { LakeScope } from "./lake-scope.ts";

const DAY_MS = 86_400_000;
const daysAgo = (days: number) =>
  new Date(Date.now() - days * DAY_MS).toISOString();
const inMicros = (time: string) => time.replace("Z", "000Z");

const visitors = Effect.map(
  readLake(
    "SELECT distinct_id FROM events WHERE event = 'visit' ORDER BY uuid",
  ),
  ({ rows }) => rows.map((row) => row["distinct_id"]),
);

const refusal = { status: 503, detail: "Visibility changed during read" };

onEachDatabase("LakeScope", (it) => {
  it.effect(
    "gives the fences, retention floor and incarnation of a project",
    () =>
      Effect.gen(function* () {
        const scope = yield* LakeScope;
        const { uuid } = yield* addProject("phc_a");
        yield* portableSql(
          "update projects set event_retention_days = 30 where id = 1",
        );
        const [open] = yield* scope.policy(1);
        expect(open).toMatchObject({
          distinct_id: null,
          cutoff: null,
          expired: null,
          days: 30,
          incarnation: uuid,
        });
        expect(open?.floor).toMatch(
          /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/u,
        );
        expect(
          Math.abs(Date.parse(open?.floor ?? "") - Date.parse(daysAgo(30))),
        ).toBeLessThan(60_000);
        const expired = daysAgo(5);
        const cutoff = daysAgo(1);
        yield* portableSql(
          `insert into basin_retention (project_id, expired_before) values (1, '${expired}')`,
        );
        yield* portableSql(
          `insert into basin_erasure (project_id, distinct_id, cutoff_received_at)
          values (1, 'b', '${cutoff}'), (1, 'a', '${cutoff}'), (1, 'kept', null),
            (2, 'other', '${cutoff}')`,
        );
        const fence = {
          cutoff: inMicros(cutoff),
          expired: inMicros(expired),
          floor: inMicros(expired),
          days: 30,
          incarnation: uuid,
        };
        expect(yield* scope.fences(1, 10)).toEqual([
          { distinct_id: "a", ...fence },
          { distinct_id: "b", ...fence },
        ]);
        expect(yield* scope.fences(1, 1)).toHaveLength(1);
      }),
  );

  it.effect("gives nothing once the project is being deleted or purged", () =>
    Effect.gen(function* () {
      const scope = yield* LakeScope;
      yield* addProject("phc_a");
      yield* addProject("phc_b");
      yield* portableSql(
        `update projects set deleting_at = '${daysAgo(0)}' where id = 1`,
      );
      yield* portableSql(
        `insert into basin_retention (project_id, deleted_at) values (2, '${daysAgo(0)}')`,
      );
      for (const id of [1, 2]) {
        expect(yield* scope.policy(id)).toEqual([]);
        expect(yield* scope.fences(id, 10)).toEqual([]);
      }
    }),
  );

  it.effect(
    "changes a cached query's facts with every erasure and the deletion mark",
    () =>
      Effect.gen(function* () {
        const scope = yield* LakeScope;
        yield* addProject("phc_a");
        const seen = new Set([JSON.stringify(yield* scope.keyFacts(1))]);
        const changes = [
          eraseEvents("ann"),
          eraseEvents("bob"),
          eraseEvents("ann"),
          portableSql(
            `insert into basin_hidden_receipts (project_id, uuid, event, hide_after)
            values (1, '0193f6d2-7c1e-7000-8000-000000000001', 'visit', '${daysAgo(0)}')`,
          ),
          portableSql(
            `update projects set deleting_at = '${daysAgo(0)}' where id = 1`,
          ),
        ];
        for (const [index, change] of changes.entries()) {
          yield* change;
          const facts = JSON.stringify(yield* scope.keyFacts(1));
          expect(JSON.stringify(yield* scope.keyFacts(1))).toBe(facts);
          seen.add(facts);
          expect(seen.size).toBe(index + 2);
        }
        expect(yield* scope.keyFacts(9)).toBeUndefined();
      }),
  );

  it.effect("hides a deleted person's events from the next query", () =>
    withWriter(() =>
      Effect.gen(function* () {
        yield* addProject("phc_a");
        yield* capture([event(1, "visit", "ann"), event(2, "visit", "bob")]);
        expect(yield* visitors).toEqual(["ann", "bob"]);
        yield* eraseEvents("ann");
        expect(yield* visitors).toEqual(["bob"]);
      }),
    ),
  );

  it.effect(
    "refuses a query that a deletion overtook, whichever step it overtook",
    () =>
      withWriter((writer) =>
        Effect.gen(function* () {
          yield* startWithMergedPeople;
          expect(
            (yield* publisher((seq) => publishIdentityBuild(1, writer, seq)))
              .kind,
          ).toBe("published");
          const scope = yield* LakeScope;
          const log = yield* IdentityLog;
          const all = yield* Effect.context<Fold>();
          const before =
            <Args extends readonly unknown[], Value, Failure>(
              distinctId: string,
              call: (...args: Args) => Effect.Effect<Value, Failure>,
            ) =>
            (...args: Args): Effect.Effect<Value, Failure> =>
              Effect.andThen(
                Effect.orDie(
                  Effect.provideContext(eraseEvents(distinctId), all),
                ),
                call(...args),
              );
          const overtaken = [
            visits.pipe(
              Effect.provideService(LakeScope, {
                ...scope,
                policy: before("a1", scope.policy),
              }),
            ),
            visits.pipe(
              Effect.provideService(IdentityLog, {
                ...log,
                delta: before("a2", log.delta),
              }),
            ),
          ] as const;
          expect(yield* Effect.flip(overtaken[0])).toMatchObject(refusal);
          expect(yield* Effect.flip(overtaken[1])).toMatchObject(refusal);
          expect(yield* visits).toEqual(["alone=d:alone"]);
        }),
      ),
    60_000,
  );
});
