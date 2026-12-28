import { sql } from "drizzle-orm";
import { Clock, Effect, Equal, Layer, Predicate, Result, Schema } from "effect";
import type { Semaphore } from "effect";
import { Digest } from "effect/crypto";
import { isSqlError, SqlError, UnknownError } from "effect/sql/SqlError";

import { D1, within } from "../db/d1.ts";
import { now } from "../db/tables/sqlite/time.ts";
import { StoredPosition } from "../server/storage/basin-cursor.ts";
import { foldProject } from "./compute/project.ts";
import type { CommandHandlers, FoldOutcome, Quarantined } from "./fold.ts";
import {
  applyWith,
  Fold,
  FoldFailed,
  isDataFailure,
  noteSkippedMerges,
} from "./fold.ts";
import { d1Commands, rotateReceiptsStep } from "./layer-d1-commands.ts";
import type { FoldConflict, FoldProbed } from "./layer-d1-failures.ts";
import { failureOf } from "./layer-d1-failures.ts";
import {
  finishStatements,
  foldStatements,
  guardStatement,
  partStatement,
  probeStatement,
} from "./layer-d1-page-writes.ts";
import type { ProjectFold } from "./layer-d1-project-rows.ts";
import type { PageSnapshot } from "./layer-d1-snapshot.ts";
import { readSnapshot } from "./layer-d1-snapshot.ts";
import type { Batch } from "./layer-d1-statements.ts";
import { perList } from "./layer-d1-statements.ts";
import type { FoldPage, ProjectRows } from "./page.ts";
import { recordingsOf } from "./page.ts";
import { eventCount, splitEvents } from "./parts.ts";

const MAX_CONFLICTS = 8;
const MAX_ERROR_CHARS = 4000;
const ROTATION_STEPS = 100;
const BATCH_MS = 60_000;

const parseState = Schema.decodeUnknownSync(
  Schema.fromJsonString(StoredPosition),
);

const quarantineStatements = (
  page: FoldPage,
  quarantined: readonly Quarantined[],
) =>
  perList(
    quarantined.map((entry) => [
      entry.projectId,
      entry.rows,
      entry.sqlstate,
      entry.error,
    ]),
    (list) => [
      sql`insert into basin_fold_quarantine
          (project_id, position, next, span, rows, sqlstate, error)
        select j.value ->> 0, ${page.expected === null ? null : JSON.stringify(page.expected)},
          ${JSON.stringify(page.next)},
          ${JSON.stringify(page.set_aside?.span ?? null)},
          j.value ->> 1, j.value ->> 2, j.value ->> 3
        from json_each(${list}) j order by j.key`,
    ],
  );

const eraseStatements = (
  page: FoldPage,
  quarantined: readonly Quarantined[],
) => {
  const { cleanup, blocks } = recordingsOf(
    page,
    quarantined.map(({ projectId }) => projectId),
  );
  return [
    ...perList(
      [...cleanup, ...blocks].map(({ projectId, sessionId }) => [
        projectId,
        sessionId,
      ]),
      (list) => [
        sql`update replay_erasures set erased_at = null, resweep_done_at = null,
            queued_at = ${now},
            generation = generation + 1
          where (project_id, session_id) in
            (select j.value ->> 0, j.value ->> 1 from json_each(${list}) j)`,
      ],
    ),
    ...perList(
      blocks.map(({ projectId, sessionId, distinctId, receivedAt }) => [
        projectId,
        sessionId,
        distinctId,
        receivedAt,
      ]),
      (list) => [
        sql`insert into replay_erasures (project_id, session_id, queued_at)
          select distinct j.value ->> 0, j.value ->> 1, ${now}
          from json_each(${list}) j
          cross join projects p on p.id = j.value ->> 0 and p.deleting_at is null
          cross join basin_erasure e on e.project_id = j.value ->> 0
            and e.distinct_id = j.value ->> 2
            and e.recordings_through >= j.value ->> 3
          left join session_recordings s on s.project_id = j.value ->> 0
            and s.session_id = j.value ->> 1
          where s.session_id is null or s.distinct_id = j.value ->> 2
          on conflict do nothing`,
        ...["session_recording_blocks", "session_recordings"].map(
          (table) => sql`
            delete from ${sql.identifier(table)} where (project_id, session_id) in
              (select d.project_id, d.session_id from json_each(${list}) j
              join replay_erasures d on d.project_id = j.value ->> 0
                and d.session_id = j.value ->> 1)`,
        ),
      ],
    ),
  ];
};

const quarantinedAs = (
  { id, rows }: Pick<ProjectRows, "id" | "rows">,
  state: string | null,
  message: string,
): Quarantined => ({
  projectId: id,
  rows,
  sqlstate: state,
  error: message.slice(0, MAX_ERROR_CHARS),
});

const computed = (
  page: FoldPage,
  projects: readonly ProjectRows[],
  snapshot: PageSnapshot,
) => {
  const folds: ProjectFold[] = [];
  const refused: Quarantined[] = [];
  for (const project of projects) {
    const state = snapshot.projects.get(project.id);
    if (state !== undefined) {
      const result = foldProject(project, state, page.test_id);
      if (Result.isFailure(result)) {
        const { message, state: code } = result.failure;
        refused.push(quarantinedAs(project, code, message));
      } else if (result.success !== null) {
        folds.push({ projectId: project.id, writes: result.success });
      }
    }
  }
  return { folds, refused };
};

const pageFold = (batch: Batch, page: FoldPage) => {
  const send = (statements: Parameters<Batch>[0]) =>
    batch(statements).pipe(Effect.mapError(failureOf));

  const brokenAmong = (
    folds: readonly ProjectFold[],
    projects: readonly ProjectRows[],
    writesOf: (folds: readonly ProjectFold[]) => Parameters<Batch>[0],
  ) =>
    Effect.map(
      Effect.forEach(folds, (fold) =>
        send([...writesOf([fold]), probeStatement()]).pipe(
          Effect.as([]),
          Effect.catchTags({
            FoldProbed: () => Effect.succeed([]),
            FoldFailed: (failure) =>
              isDataFailure(failure)
                ? Effect.succeed(
                    projects
                      .filter(({ id }) => id === fold.projectId)
                      .map((project) =>
                        quarantinedAs(project, failure.state, failure.message),
                      ),
                  )
                : Effect.fail(failure),
          }),
        ),
      ),
      (found) => found.flat(),
    );

  const accepted = (projects: readonly ProjectRows[], snapshot: PageSnapshot) =>
    Effect.gen(function* () {
      const { folds, refused } = computed(page, projects, snapshot);
      const [first] = refused;
      if (first !== undefined && page.set_aside === undefined) {
        return yield* new FoldFailed({
          state: first.sqlstate ?? "no SQLSTATE",
          message: first.error,
        });
      }
      return { folds, refused };
    });

  const commit = (
    projects: readonly ProjectRows[],
    snapshot: PageSnapshot,
    finish: (quarantined: readonly Quarantined[]) => Parameters<Batch>[0],
  ) =>
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const { folds, refused } = yield* accepted(projects, snapshot);
      const guards = snapshot.guards.map((guard) => guardStatement(guard));
      const writesOf = (of: readonly ProjectFold[]) => [
        ...guards,
        ...foldStatements(of, snapshot.slot, nowMs),
      ];
      const write = (
        of: readonly ProjectFold[],
        quarantined: readonly Quarantined[],
      ) =>
        Effect.as(send([...writesOf(of), ...finish(quarantined)]), quarantined);
      const skipped = folds.reduce(
        (total, { writes }) => total + writes.persons.skippedMerges,
        0,
      );
      return yield* write(folds, refused).pipe(
        Effect.tap(noteSkippedMerges(skipped)),
        Effect.catchTag("FoldFailed", (failure) =>
          Effect.gen(function* () {
            if (page.set_aside === undefined || !isDataFailure(failure)) {
              return yield* failure;
            }
            const broken = yield* brokenAmong(folds, projects, writesOf);
            const ids = new Set(broken.map(({ projectId }) => projectId));
            return yield* write(
              folds.filter(({ projectId }) => !ids.has(projectId)),
              [...refused, ...broken],
            );
          }),
        ),
      );
    });

  return Effect.gen(function* () {
    const quarantined: Quarantined[] = page.projects.flatMap((project) =>
      "error" in project ? [quarantinedAs(project, null, project.error)] : [],
    );
    let rest: readonly ProjectRows[] = page.projects
      .filter((project): project is ProjectRows => !("error" in project))
      .toSorted((left, right) => left.id - right.id);
    const setAside = (found: readonly Quarantined[]) => {
      quarantined.push(...found);
      const ids = new Set(found.map(({ projectId }) => projectId));
      rest = rest.filter(({ id }) => !ids.has(id));
    };
    let limit = Number.POSITIVE_INFINITY;
    for (;;) {
      const events = eventCount(rest);
      const whole = limit >= events;
      const [part, later] = whole ? [rest, []] : splitEvents(rest, limit);
      const snapshot = yield* readSnapshot(send, page, part, limit > 1);
      const state =
        snapshot.cursor === null ? null : parseState(snapshot.cursor);
      if (
        !Equal.equals(state, page.expected) ||
        !Equal.equals(snapshot.lanes, page.skipped ?? [])
      ) {
        return { _tag: "CursorMoved" } satisfies FoldOutcome;
      }
      if (snapshot.heavy) {
        if (whole) {
          setAside((yield* accepted(part, snapshot)).refused);
        }
        limit = Math.ceil(Math.min(limit, events) / 2);
      } else if (whole) {
        const all = (found: readonly Quarantined[]) =>
          [...quarantined, ...found].toSorted(
            (left, right) => left.projectId - right.projectId,
          );
        const found = yield* commit(part, snapshot, (broken) => [
          ...finishStatements(page),
          ...quarantineStatements(page, all(broken)),
          ...eraseStatements(page, all(broken)),
        ]);
        return {
          _tag: "Applied",
          quarantined: all(found),
        } satisfies FoldOutcome;
      } else {
        const found = yield* commit(part, snapshot, () => [
          partStatement(page),
        ]);
        rest = later;
        setAside(found);
      }
    }
  });
};

const settled = <Value, Requirements>(
  effect: Effect.Effect<
    Value,
    FoldConflict | FoldFailed | FoldProbed,
    Requirements
  >,
): Effect.Effect<Value, FoldFailed, Requirements> =>
  effect.pipe(
    Effect.retry({
      times: MAX_CONFLICTS,
      while: Predicate.isTagged("FoldConflict"),
    }),
    Effect.catchTags({
      FoldConflict: ({ cause }) =>
        Effect.fail(
          new FoldFailed({
            state: "40001",
            message: "Rows the fold read kept changing",
            cause,
          }),
        ),
      FoldProbed: (cause) =>
        Effect.fail(
          new FoldFailed({
            state: "no SQLSTATE",
            message: "Unexpected fold probe",
            cause,
          }),
        ),
    }),
  );

const queryFailureOf = ({ cause, message }: FoldFailed): SqlError =>
  isSqlError(cause)
    ? cause
    : new SqlError({ reason: new UnknownError({ cause, message }) });

export const FoldD1 = (
  section: Semaphore.Semaphore,
): Layer.Layer<Fold, never, D1> => {
  const exclusively = <Value>(
    effect: Effect.Effect<Value, FoldConflict | FoldFailed | FoldProbed>,
  ) => section.withPermit(settled(effect));
  const command = <Value>(
    effect: Effect.Effect<Value, FoldConflict | FoldFailed | FoldProbed>,
  ) => Effect.mapError(exclusively(effect), queryFailureOf);
  return Layer.effect(
    Fold,
    Effect.gen(function* () {
      const database = yield* D1;
      const batch: Batch = (statements) =>
        within(BATCH_MS)(database.batch(statements));
      const digest = yield* Digest.Digest;
      const commands = d1Commands(batch);
      const rotateReceipts = Effect.fn(function* (behind: boolean) {
        for (let step = 0; step < ROTATION_STEPS; step += 1) {
          const state = yield* command(rotateReceiptsStep(batch, behind));
          if (state !== "draining") {
            return state === "rotated";
          }
        }
        return false;
      });
      const handlers: CommandHandlers<SqlError> = {
        DeletePersons: (input) => command(commands.DeletePersons(input)),
        DeleteRecordings: (input) => command(commands.DeleteRecordings(input)),
        ExpireRecordings: (input) => command(commands.ExpireRecordings(input)),
        ReassignGroup: (input) => command(commands.ReassignGroup(input)),
        AdvanceRetention: (input) => command(commands.AdvanceRetention(input)),
        FenceDeletedProject: (input) =>
          command(commands.FenceDeletedProject(input)),
        RotateReceipts: ({ behind }) => rotateReceipts(behind),
      };
      return {
        applyPage: (page) =>
          exclusively(
            Effect.provideService(pageFold(batch, page), Digest.Digest, digest),
          ),
        apply: applyWith(handlers),
      };
    }),
  ).pipe(Layer.provide(Digest.layerWebCrypto));
};
