import { Effect, Option, Schema } from "effect";

import {
  ErasureFile,
  EventErasure,
  FileStates,
} from "../../event-erasure/event-erasure.ts";
import type { EraseStep } from "../storage/erase-events.ts";
import type { EventLake } from "../storage/event-files.ts";
import { rowsIn } from "./erase-lake.ts";
import type { eraseModel } from "./erase-model.ts";
import type { eventLake } from "./event-lake.ts";

const NONE = {
  heldAfterCompleting: [],
  completedOnceFound: [],
  ownManifestsLeft: [],
  deletionsLeftOut: [],
  wrongResults: [],
  foreignFilesRemoved: [],
};

export const KEEPS_EVERY_RULE: Readonly<
  Record<keyof typeof NONE, readonly string[]>
> = NONE;

const keyIn = (path: string) => path.replace("s3://lake/", "");

export const ownWrites = (lake: EventLake) => {
  const own = new Set<string>();
  const foreignFilesRemoved: string[] = [];
  const watched: EventLake = {
    ...lake,
    resolver: {
      ...lake.resolver,
      writer: (path) => {
        own.add(keyIn(path));
        const { writer } = lake.resolver;
        if (writer === undefined) {
          throw new Error("the lake can't be written");
        }
        return writer(path);
      },
    },
    upload: (path) =>
      Effect.suspend(() => {
        own.add(keyIn(path));
        return lake.upload(path);
      }),
    remove: (path) =>
      Effect.suspend(() => {
        if (!own.has(keyIn(path))) {
          foreignFilesRemoved.push(path);
        }
        return lake.remove(path);
      }),
  };
  return { lake: watched, own, foreignFilesRemoved };
};

const files = Effect.flatMap(
  rowsIn("event_erasure_files"),
  Schema.decodeUnknownEffect(Schema.Array(ErasureFile)),
);

export const eraseRules = (
  lake: ReturnType<typeof eventLake>,
  model: ReturnType<typeof eraseModel>,
  { own, foreignFilesRemoved }: ReturnType<typeof ownWrites>,
) => {
  let compared = "";
  let known = new Set<string>();

  const leftOut = (through: number) =>
    Effect.gen(function* () {
      const cutoffs = model.cutoffsThrough(through);
      const comparing = `${through} ${cutoffs.length}`;
      if (comparing === compared) {
        return [];
      }
      compared = comparing;
      const { people } = yield* (yield* EventErasure).erased;
      return cutoffs
        .filter(
          ({ projectId, distinctId, at }) =>
            !people.some(
              (person) =>
                person.projectId === projectId &&
                person.distinctId === distinctId &&
                Date.parse(person.through) >= at,
            ),
        )
        .map(({ projectId, distinctId }) => `${projectId} ${distinctId}`);
    });

  const results = Effect.map(files, (saved) =>
    saved.flatMap(({ path, state }) => {
      const key = keyIn(path);
      const file = lake.files.get(key);
      return FileStates.$is("Read")(state) &&
        file?.uploaded.getTime() === state.uploaded &&
        file.bytes.length === state.size
        ? [{ key, projects: state.projects }]
        : [];
    }),
  );

  const wrongResults = (through: number) =>
    Effect.gen(function* () {
      const wrong: string[] = [];
      for (const { key, projects } of yield* results) {
        const expected = yield* model.projectsIn(key, through);
        if (
          expected.size !== projects.length ||
          projects.some((projectId) => !expected.has(projectId))
        ) {
          wrong.push(key);
        }
      }
      return wrong;
    });

  const completedOnceFound = (completed: readonly string[]) =>
    Effect.gen(function* () {
      const read = new Set((yield* results).map(({ key }) => key));
      return (yield* model.held(completed)).filter((key) => read.has(key));
    });

  return {
    after: (step: EraseStep, completed: readonly string[]) =>
      Effect.gen(function* () {
        const checked =
          step === "idle"
            ? completed
            : completed.filter((person) => !known.has(person));
        known = new Set(completed);
        const covered = yield* (yield* EventErasure).covered;
        const through = Option.match(covered, {
          onNone: () => -Infinity,
          onSome: (round) => round.through.epochMilliseconds,
        });
        return {
          heldAfterCompleting: yield* model.held(checked),
          completedOnceFound: yield* completedOnceFound(completed),
          ownManifestsLeft: (yield* model.manifestsWith(checked)).filter(
            (key) => own.has(key) && key.endsWith(".avro"),
          ),
          deletionsLeftOut: yield* leftOut(through),
          wrongResults: yield* wrongResults(through),
          foreignFilesRemoved: [...foreignFilesRemoved],
        };
      }),
  };
};
