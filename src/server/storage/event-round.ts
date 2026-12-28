import { Effect } from "effect";

import { EventErasure, FileStates } from "../../event-erasure/event-erasure.ts";
import type {
  ErasureFile,
  ErasureRun,
  FileState,
} from "../../event-erasure/event-erasure.ts";
import type { ErasedRows } from "./erased-rows.ts";
import { erasedIn, openFile } from "./event-file-rows.ts";
import type { EventLake, StoredFile } from "./event-files.ts";
import { oldestOfEach } from "./late-events.ts";

const LISTED_AT_ONCE = 1000;

const MANIFEST_LIST = /\/metadata\/snap-[^/]*\.avro$/u;

interface Reading {
  readonly run: ErasureRun;
  readonly lake: EventLake;
  readonly erased: ErasedRows;
  readonly limits: {
    readonly scannedRows: number;
    readonly scannedFiles: number;
  };
}

interface UnreadFile {
  readonly path: string;
  readonly state: Extract<FileState, { readonly _tag: "Unread" }>;
}

const isUnread = (file: ErasureFile): file is UnreadFile =>
  FileStates.$is("Unread")(file.state);

const readFile = (
  { lake, erased }: Reading,
  { path, state: { size, uploaded } }: UnreadFile,
) =>
  Effect.gen(function* () {
    const file = yield* openFile(lake, path, size);
    const { projects, events } = yield* erasedIn(file, erased);
    const state = FileStates.Read({
      size,
      uploaded,
      projects,
      rewritten: false,
    });
    return { path, state, events, rows: file.rows };
  }).pipe(
    Effect.catchTag("LakeTableError", (failure) =>
      Effect.gen(function* () {
        const stored = yield* lake.fileAt(path);
        return yield* stored?.size === size &&
        stored.uploaded.getTime() === uploaded
          ? Effect.fail(failure)
          : Effect.undefined;
      }),
    ),
  );

export const readFiles = (work: Reading, unread: readonly ErasureFile[]) =>
  Effect.gen(function* () {
    const erasure = yield* EventErasure;
    let rows = 0;
    let isAnyGone = false;
    for (const listed of unread.filter((file) => isUnread(file))) {
      if (rows >= work.limits.scannedRows) {
        break;
      }
      const file = yield* readFile(work, listed);
      if (file === undefined) {
        yield* erasure.forget(listed.path);
        isAnyGone = true;
        continue;
      }
      const { path, state, events } = file;
      rows += file.rows;
      yield* erasure.markRead(
        work.run,
        [{ path, state }],
        oldestOfEach(events),
      );
    }
    return { isAnyGone };
  });

export const listFiles = (run: ErasureRun, stored: readonly StoredFile[]) =>
  Effect.gen(function* () {
    const erasure = yield* EventErasure;
    const files = stored.map(({ path, size, uploaded }) => ({
      path,
      state: FileStates.Unread({ size, uploaded: uploaded.getTime() }),
    }));
    for (let from = 0; from < files.length; from += LISTED_AT_ONCE) {
      yield* erasure.list(run, files.slice(from, from + LISTED_AT_ONCE));
    }
  });

export const leftBehind = (lake: EventLake, own: readonly ErasureFile[]) =>
  Effect.filter(
    own.filter(({ path }) => !MANIFEST_LIST.test(path)),
    ({ path }) => Effect.map(lake.fileAt(path), (found) => found !== undefined),
  );

export const isRewritten = ({ state }: ErasureFile) =>
  FileStates.$is("Read")(state) && state.rewritten;

export const blockedBy = (found: readonly ErasureFile[]) =>
  Effect.gen(function* () {
    const blocked = new Set<number>();
    for (const { path, state } of found) {
      if (FileStates.$is("Read")(state)) {
        yield* Effect.logWarning(
          "a file outside the events table still holds deleted events, so their deletions stay pending",
          { path, projects: state.projects },
        );
        for (const projectId of state.projects) {
          blocked.add(projectId);
        }
      }
    }
    return [...blocked];
  });
