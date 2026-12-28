import { expect } from "@effect/vitest";
import { Effect, Exit } from "effect";

import { IdentityLog } from "../../identity-log/identity-log.ts";
import { onDatabases, portableSql } from "../testing/databases.ts";
import { backup, restore } from "../testing/identity-backup.ts";
import {
  cutBuilds,
  cutCandidates,
  eraseEvents,
  publisher,
  startWithMergedPeople,
  visits,
  withWriter,
} from "../testing/identity-lake.ts";
import type { BuildWriter } from "./identity-build.ts";
import { IdentityBuildFailed } from "./identity-build.ts";
import type { LakeSeqQuery } from "./identity-log.ts";
import { forgetMissingBuilds } from "./identity-publisher-missing.ts";
import {
  collectIdentityBuilds,
  compactIdentityBuild,
  publishIdentityBuilds,
  runIdentityPublisher,
} from "./identity-publisher.ts";

const VISITS = Exit.succeed(["a1=d:u1", "u1=d:u1", "a2=d:u2", "alone=d:alone"]);
const DUE = new Date(60_000);
const NOT_DUE = new Date(120_000);

const run = (
  writer: BuildWriter,
  at = NOT_DUE,
  lakeOf: (lake: LakeSeqQuery) => LakeSeqQuery = (lake) => lake,
  options: Parameters<typeof runIdentityPublisher>[3] = {},
) =>
  publisher((lake) =>
    runIdentityPublisher(writer, lakeOf(lake), at, {
      recheckMs: 0,
      ...options,
    }),
  );

const build = Effect.flatMap(IdentityLog, (log) =>
  Effect.map(log.state(1), (state) => state?.build?.id),
);

const WORKER = "publisher";

const compact = (
  writer: BuildWriter,
  lakeOf: (lake: LakeSeqQuery) => LakeSeqQuery = (lake) => lake,
) =>
  publisher((lake) =>
    compactIdentityBuild(1, writer, lakeOf(lake), {
      soft: { rows: 1, bytes: 1, files: 1 },
      worker: WORKER,
    }),
  );

const RESTORE_POINTS = [
  [
    "a batch waits to be seen in the lake",
    (writer: BuildWriter) =>
      Effect.andThen(eraseEvents("a51"), run(writer)).pipe(
        cutBuilds("promote", "before"),
        Effect.exit,
      ),
  ],
  [
    "a new build waits to be seen in the lake",
    (writer: BuildWriter) =>
      compact(writer).pipe(
        cutCandidates("baseVerified", "before"),
        Effect.exit,
      ),
  ],
  [
    "a new build is about to go live",
    (writer: BuildWriter) =>
      compact(writer).pipe(cutCandidates("swap", "before"), Effect.exit),
  ],
] as const;

const replaceBuild = (writer: BuildWriter) =>
  Effect.gen(function* () {
    const compacted = yield* compact(writer);
    expect(compacted.kind).toBe("promoted");
    const collected = yield* collectIdentityBuilds(writer, { graceMs: 0 });
    expect(collected.builds).toHaveLength(1);
  });

onDatabases(["d1"])("a restored backup", (it) => {
  it.effect(
    "gets a new identity build when the lake no longer has its own",
    () =>
      withWriter((writer) =>
        Effect.gen(function* () {
          yield* startWithMergedPeople;
          yield* run(writer);
          yield* eraseEvents("a50");
          yield* run(writer);
          const old = yield* build;
          yield* backup;
          yield* replaceBuild(writer);
          yield* restore;
          expect(yield* build).toBe(old);
          expect(Exit.isFailure(yield* Effect.exit(visits))).toBe(true);

          yield* run(writer, DUE);
          expect(yield* build).toBe(old);
          yield* run(writer);
          expect(yield* build).toBeUndefined();
          yield* run(writer);
          expect(yield* Effect.exit(visits)).toEqual(VISITS);
          const rebuilt = yield* build;
          expect(rebuilt).not.toBe(old);

          yield* run(writer, DUE);
          yield* run(writer);
          expect(yield* build).toBe(rebuilt);
        }),
      ),
    120_000,
  );

  it.effect(
    "gets a new identity build even while removing old builds fails",
    () =>
      withWriter((writer) =>
        Effect.gen(function* () {
          const now = { graceMs: 0, worker: WORKER };
          const stuck = {
            ...writer,
            collect: () =>
              Effect.fail(new IdentityBuildFailed({ cause: "unreadable" })),
          };
          yield* startWithMergedPeople;
          yield* run(writer);
          yield* eraseEvents("a50");
          yield* run(writer);
          yield* compact(writer);
          yield* eraseEvents("a51");
          yield* run(writer);
          yield* backup;
          yield* compact(writer);
          yield* collectIdentityBuilds(writer, now);
          yield* restore;
          expect(Exit.isFailure(yield* Effect.exit(visits))).toBe(true);

          for (const at of [DUE, NOT_DUE, NOT_DUE]) {
            const ran = yield* Effect.exit(run(stuck, at, undefined, now));
            expect(Exit.isFailure(ran)).toBe(true);
          }
          expect(yield* Effect.exit(visits)).toEqual(VISITS);
        }),
      ),
    120_000,
  );

  for (const [point, stop] of RESTORE_POINTS) {
    it.effect(
      `gets a new identity build when it was made while ${point}`,
      () =>
        withWriter((writer) =>
          Effect.gen(function* () {
            yield* startWithMergedPeople;
            yield* run(writer);
            yield* eraseEvents("a50");
            yield* run(writer);
            yield* stop(writer);
            yield* backup;
            yield* run(writer);
            yield* replaceBuild(writer);
            yield* eraseEvents("a52");
            yield* run(writer);
            yield* replaceBuild(writer);
            yield* restore;
            expect(Exit.isFailure(yield* Effect.exit(visits))).toBe(true);

            const later = (at: Date, worker = WORKER) =>
              run(writer, at, undefined, { pendingTimeoutMs: 0, worker });
            yield* later(DUE, "a worker that finds the build taken");
            yield* later(NOT_DUE);
            yield* later(NOT_DUE);
            yield* later(NOT_DUE);
            yield* later(NOT_DUE);
            expect(yield* Effect.exit(visits)).toEqual(VISITS);
            const settled = yield* build;
            yield* later(DUE);
            yield* later(NOT_DUE);
            expect(yield* build).toBe(settled);
          }),
        ),
      120_000,
    );
  }

  it.effect(
    "keeps its identity build while the lake can't be read",
    () =>
      withWriter((writer) =>
        Effect.gen(function* () {
          yield* startWithMergedPeople;
          yield* run(writer);
          const old = yield* build;
          for (const answer of [
            Effect.fail("R2 SQL answered 503."),
            Effect.succeed([]),
          ]) {
            yield* run(writer, DUE, () => () => answer);
            expect(yield* build).toBe(old);
          }
          expect(yield* Effect.exit(visits)).toEqual(VISITS);
        }),
      ),
    120_000,
  );
});

const wrongly: (lake: LakeSeqQuery) => LakeSeqQuery = () => () =>
  Effect.succeed([{ build_rows: 1000, build_checksum: null }]);

const settled = (writer: BuildWriter) =>
  Effect.gen(function* () {
    yield* startWithMergedPeople;
    yield* run(writer);
    yield* eraseEvents("a50");
    yield* run(writer);
    const old = yield* build;
    expect(old).toBeDefined();
    return old;
  });

onDatabases(["d1"])("an identity build the lake counts wrong", (it) => {
  it.effect("is kept when the next check finds it", () =>
    withWriter((writer) =>
      Effect.gen(function* () {
        const old = yield* settled(writer);
        yield* run(writer, DUE, wrongly);
        yield* run(writer);
        yield* run(writer, DUE, wrongly);
        expect(yield* build).toBe(old);
      }),
    ),
  );

  it.effect("is kept until some time has passed between two checks", () =>
    withWriter((writer) =>
      Effect.gen(function* () {
        const old = yield* settled(writer);
        const soon = { recheckMs: 60_000 };
        yield* run(writer, DUE, wrongly, soon);
        yield* run(writer, DUE, wrongly, soon);
        expect(yield* build).toBe(old);
        yield* run(writer, DUE, wrongly);
        expect(yield* build).toBeUndefined();
      }),
    ),
  );

  it.effect("is kept when it was published to between two checks", () =>
    withWriter((writer) =>
      Effect.gen(function* () {
        const old = yield* settled(writer);
        yield* run(writer, DUE, wrongly);
        yield* eraseEvents("a51");
        yield* publisher((lake) => publishIdentityBuilds(writer, lake));
        yield* publisher((lake) => publishIdentityBuilds(writer, lake));
        yield* run(writer, NOT_DUE, wrongly);
        expect(yield* build).toBe(old);
      }),
    ),
  );

  it.effect("is never replaced by an older one that was being made", () =>
    withWriter((writer) =>
      Effect.gen(function* () {
        const old = yield* settled(writer);
        yield* compact(writer).pipe(
          cutCandidates("swap", "before"),
          Effect.exit,
        );
        const [candidate] = yield* portableSql(
          "select build_id from basin_identity_candidates",
        );
        expect(candidate).toBeDefined();
        const check = publisher(() =>
          forgetMissingBuilds(
            wrongly(() => Effect.succeed([])),
            DUE,
            0,
          ),
        );
        yield* check;
        expect(yield* build).toBe(old);
        yield* check;
        expect(yield* build).toBeUndefined();
        expect(
          yield* portableSql("select 1 from basin_identity_candidates"),
        ).toEqual([]);
        expect(
          yield* portableSql(
            "select 1 from basin_identity_builds where state <> 'retired'",
          ),
        ).toEqual([]);
        yield* run(writer);
        yield* run(writer);
        expect(yield* Effect.exit(visits)).toEqual(VISITS);
      }),
    ),
  );

  it.effect("isn't checked for a mark left on an earlier build", () =>
    withWriter((writer) =>
      Effect.gen(function* () {
        yield* settled(writer);
        yield* portableSql(
          "insert into basin_identity_builds (project_id, build_id, state, retired_at) values (1, 'earlier', 'suspect', '2026-01-01T00:00:00.000Z')",
        );
        let asked = 0;
        const counting = () => {
          asked += 1;
          return Effect.succeed([]);
        };
        yield* publisher(() => forgetMissingBuilds(counting, NOT_DUE, 0));
        expect(asked).toBe(0);
        yield* publisher(() => forgetMissingBuilds(counting, DUE, 0));
        expect(asked).toBe(1);
      }),
    ),
  );

  it.effect("goes live only on a clear answer", () =>
    withWriter((writer) =>
      Effect.gen(function* () {
        const old = yield* settled(writer);
        yield* compact(writer).pipe(
          cutCandidates("swap", "before"),
          Effect.exit,
        );
        const unclear = yield* compact(writer, () => () => Effect.succeed([]));
        expect(unclear.kind).toBe("waiting");
        expect(yield* build).toBe(old);
        expect((yield* compact(writer)).kind).toBe("promoted");
      }),
    ),
  );
});

onDatabases(["postgres"])("a wrong count from the lake", (it) => {
  it.effect("is never asked for, and changes no identity build", () =>
    withWriter((writer) =>
      Effect.gen(function* () {
        const asked: string[] = [];
        const wrong = (): LakeSeqQuery => (query) =>
          Effect.sync(() => {
            asked.push(query("builds"));
            return [{ build_rows: 1000, build_checksum: null }];
          });
        yield* startWithMergedPeople;
        yield* run(writer);
        yield* eraseEvents("a50");
        yield* run(writer);
        const old = yield* build;
        expect(old).toBeDefined();
        yield* run(writer, DUE, wrong);
        expect(yield* build).toBe(old);

        yield* compact(writer).pipe(
          cutCandidates("swap", "before"),
          Effect.exit,
        );
        expect(yield* build).toBe(old);
        expect((yield* compact(writer, wrong)).kind).toBe("promoted");
        expect(yield* build).not.toBe(old);
        expect(asked).toEqual([]);
        expect(yield* Effect.exit(visits)).toEqual(VISITS);
      }),
    ),
  );
});
