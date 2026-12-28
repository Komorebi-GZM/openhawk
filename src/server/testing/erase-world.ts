import { setTimeout } from "node:timers/promises";

import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { Fold } from "../../fold/fold.ts";
import { Timestamp } from "../api/row-schemas.ts";
import type { EraseStep } from "../storage/erase-events.ts";
import { portableSql } from "./databases.ts";
import { event, foldAll, step, sweep } from "./erase-lake.ts";
import { eraseModel } from "./erase-model.ts";
import { eraseRules, KEEPS_EVERY_RULE, ownWrites } from "./erase-rules.ts";
import { eventLake } from "./event-lake.ts";
import { foreignFiles } from "./foreign-files.ts";
import { addProject } from "./projects.ts";
import type { Fault } from "./unreliable-lake.ts";
import { unreliable } from "./unreliable-lake.ts";

export const PEOPLE = ["ann@shop.test", "bob@shop.test"] as const;
export const SHOPPER = "dee@shop.test";

const People = Schema.Array(Schema.Struct({ person: Schema.String }));
const Cutoffs = Schema.Tuple([Schema.Struct({ cutoff: Timestamp })]);

const below = (random: () => number, limit: number) =>
  Math.floor(random() * limit);

const somebody = (random: () => number) =>
  PEOPLE[below(random, PEOPLE.length)] ?? SHOPPER;

const completed = Effect.map(
  Effect.flatMap(
    portableSql(`select person_id as person from event_deletions
      where delete_verified_at is not null`),
    Schema.decodeUnknownEffect(People),
  ),
  (found) => found.map(({ person }) => person),
);

export const eraseWorld = (random: () => number) =>
  Effect.gen(function* () {
    const lake = eventLake();
    const model = eraseModel(lake);
    const { id: shop } = yield* addProject("phc_shop");
    const { id: other } = yield* addProject("phc_other");
    const { id: deletable } = yield* addProject("phc_deleted");
    const projects = [shop, other];
    const { lake: flaky, failNext } = unreliable(lake.lake);
    const writes = ownWrites(flaky);
    const erased = { ...lake, lake: writes.lake };
    const others = foreignFiles(lake, model, writes.own, random);
    const rules = eraseRules(lake, model, writes);
    const story: string[] = [];
    const moments = [Date.now()];
    const oneStep = Effect.gen(function* () {
      const last = yield* step(erased).pipe(
        Effect.catchTag("LakeTableError", () =>
          Effect.succeed("more" as const),
        ),
      );
      expect(
        yield* rules.after(last, yield* completed),
        story.join(", "),
      ).toEqual(KEEPS_EVERY_RULE);
      return last;
    });

    const someProject = () => projects[below(random, 2)] ?? shop;

    const rowsOf = (
      projectId: number,
      people: readonly string[],
      received: number,
      broken = below(random, 5) === 0,
    ) =>
      people.map((person) => ({
        ...event(
          projectId === deletable ? `deleted-${person}` : person,
          new Date(received).toISOString(),
          projectId,
        ),
        ingestedAt: `2026-12-2${below(random, 2)}T10:00:00.000Z`,
        ...(broken ? { properties: "{broken" } : {}),
      }));
    const store = (...sent: Parameters<typeof rowsOf>) =>
      Effect.gen(function* () {
        const rows = rowsOf(...sent);
        yield* lake.append(rows);
        yield* others.remember;
        model.sent(rows);
      });
    const remove = (
      projectId: number,
      distinctId: string,
      { keepPerson = false, deleteEvents: deletesEvents = true } = {},
    ) =>
      Effect.gen(function* () {
        const found = yield* portableSql(
          `select person_id as person from person_distinct_ids
            where project_id = ${projectId} and distinct_id = '${distinctId}'`,
        ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(People)));
        yield* (yield* Fold).apply({
          _tag: "DeletePersons",
          projectId,
          target: { distinctIds: [distinctId] },
          flags: {
            deleteEvents: deletesEvents,
            deleteRecordings: false,
            keepPerson,
          },
        });
        if (deletesEvents) {
          const [{ cutoff }] = yield* portableSql(
            `select cutoff_received_at as cutoff from basin_erasure
              where project_id = ${projectId} and distinct_id = '${distinctId}'`,
          ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Cutoffs)));
          model.deleted(
            { projectId, distinctId, at: cutoff.epochMilliseconds },
            found.map(({ person }) => person),
          );
        }
      });
    const startUpload = (...sent: Parameters<typeof rowsOf>) =>
      Effect.suspend(() => others.startUpload(rowsOf(...sent)));
    const steps = Effect.gen(function* () {
      for (let left = 1 + below(random, 8); left > 0; left -= 1) {
        yield* oneStep;
      }
    });
    const failing = (place: Fault) =>
      Effect.suspend(() => {
        failNext(place);
        return steps;
      });
    const fold = Effect.andThen(foldAll(lake), Effect.sync(model.folded));
    const check = Effect.gen(function* () {
      expect(
        yield* model.heldInTable(yield* completed),
        story.join(", "),
      ).toEqual([]);
      expect(yield* model.lost, story.join(", ")).toEqual({
        missing: 0,
        repeated: 0,
        unknown: 0,
        changed: 0,
      });
    });
    const round = Effect.gen(function* () {
      let last: EraseStep = "more";
      for (let count = 0; last === "more" && count < 200; count += 1) {
        last = yield* oneStep;
      }
      yield* check;
    });
    const week = Effect.gen(function* () {
      story.push("a week");
      yield* fold;
      yield* lake.expire;
      yield* round;
      yield* sweep(erased);
      yield* round;
    });
    const pause = Effect.promise(() => setTimeout(2));

    const actions = {
      send: Effect.suspend(() => {
        const now = Date.now();
        moments.push(now);
        return Effect.forEach([...projects, deletable], (projectId) =>
          store(
            projectId,
            [...PEOPLE.filter(() => random() < 0.6), SHOPPER, SHOPPER],
            now,
          ),
        );
      }),
      sendLate: Effect.suspend(() =>
        store(
          someProject(),
          [somebody(random)],
          moments[below(random, moments.length)] ?? 0,
        ),
      ),
      remove: Effect.suspend(() => remove(someProject(), somebody(random))),
      removeEvents: Effect.suspend(() =>
        remove(someProject(), somebody(random), { keepPerson: true }),
      ),
      removeProfile: Effect.suspend(() =>
        remove(someProject(), somebody(random), { deleteEvents: false }),
      ),
      removeProject: Effect.gen(function* () {
        const now = new Date();
        yield* portableSql(`update projects
          set deleting_at = '${now.toISOString()}'
          where id = ${deletable} and deleting_at is null`);
        yield* portableSql(`insert into basin_retention (project_id, deleted_at)
          select id, deleting_at from projects where id = ${deletable}
          on conflict (project_id) do nothing`);
        model.deletedProject(deletable, now.getTime());
      }),
      steps,
      failedCommit: failing("commit"),
      failedManifest: failing("manifest"),
      failedUpload: failing("upload"),
      merge: Effect.suspend(() => lake.merge),
      mergeFirst: Effect.suspend(() => {
        lake.beforeNextCommit(lake.merge);
        return steps;
      }),
      failedMerge: Effect.suspend(() => others.failedMerge(below(random, 5))),
      slowMerge: Effect.asVoid(others.slowMerge),
      slowMergeFails: others.slowMergeFails,
      removeForeign: others.remove,
      startUpload: Effect.suspend(() =>
        startUpload(
          someProject(),
          [somebody(random), ...(random() < 0.5 ? [SHOPPER] : [])],
          moments[below(random, moments.length)] ?? 0,
        ),
      ),
      commitUpload: others.commitUpload,
      startLateMerge: others.startLateMerge,
      commitMerge: others.commitMerge,
      storeOutside: others.storeCopy("copy"),
      storeNamedLikeOurs: others.storeCopy("erasure"),
      storeManifestLikeOurs: Effect.sync(() => {
        lake.store(
          `events/metadata/${crypto.randomUUID()}-added.avro`,
          new TextEncoder().encode(somebody(random)),
        );
      }),
      replace: others.replace,
      fold,
      cleanup: Effect.suspend(() => sweep(erased)),
      week,
    };
    yield* actions.send;
    const names = Object.keys(actions).filter(
      (name): name is keyof typeof actions => name in actions,
    );

    return {
      lake,
      erased,
      model,
      story,
      check,
      round,
      shop,
      other,
      deletable,
      completed,
      store,
      remove,
      removeProject: actions.removeProject,
      failNext,
      others,
      oneStep,
      startUpload,
      fold,
      pause,
      week,
      act: Effect.gen(function* () {
        const name = names[below(random, names.length)] ?? "steps";
        story.push(name);
        yield* actions[name];
        yield* check;
        yield* pause;
      }),
      withoutLeftFiles: others.settle,
    };
  });

export type EraseWorld = Effect.Success<ReturnType<typeof eraseWorld>>;
