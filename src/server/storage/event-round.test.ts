import { expect, it } from "@effect/vitest";
import { Array, Effect, Layer } from "effect";

import { EventErasure, FileStates } from "../../event-erasure/event-erasure.ts";
import type { ArrivedEvent } from "../../event-erasure/event-erasure.ts";
import { event } from "../testing/erase-lake.ts";
import { eventLake } from "../testing/event-lake.ts";
import { erasedRows } from "./erased-rows.ts";
import { readFiles } from "./event-round.ts";

const PEOPLE = 200_000;

it.effect(
  "reads a file with the events of very many deleted people",
  () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const events = Array.makeBy(PEOPLE, (index) => event(`person-${index}`));
      yield* lake.append(events);
      const unread = (yield* lake.lake.list("s3://lake/events/data/")).map(
        ({ path, size, uploaded }) => ({
          path,
          state: FileStates.Unread({ size, uploaded: uploaded.getTime() }),
        }),
      );
      const found: (readonly ArrivedEvent[])[] = [];
      yield* readFiles(
        {
          run: {
            id: "run",
            sourcePath: null,
            sourceToken: null,
            cleanSequence: null,
          },
          lake: lake.lake,
          erased: erasedRows(
            events.map(({ projectId, distinctId }) => ({
              projectId,
              distinctId,
              through: "2026-12-21T00:00:00.000000Z",
            })),
            [],
          ),
          limits: { scannedRows: PEOPLE, scannedFiles: 1 },
        },
        unread,
      ).pipe(
        Effect.provide(
          Layer.mock(EventErasure, {
            markRead: (_run, _files, some) =>
              Effect.sync(() => {
                found.push(some);
              }),
          }),
        ),
      );
      expect(found.map((some) => some.length)).toEqual([PEOPLE]);
    }),
  30_000,
);
