import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { Fold } from "../../fold/fold.ts";
import { IdentityBuilds } from "../../identity-log/identity-builds.ts";
import { IdentityCandidates } from "../../identity-log/identity-candidates.ts";
import { IdentityLog } from "../../identity-log/identity-log.ts";
import { LAKE_ANSWERS } from "../api/lake-answers.ts";
import { readEvents } from "../storage/basin-reader.ts";
import { EventQuery } from "../storage/event-query.ts";
import type { BuildWriter } from "../storage/identity-build.ts";
import { lakeSeqQuery } from "../storage/identity-log.ts";
import type { PublishOptions } from "../storage/identity-publisher.ts";
import {
  compactIdentityBuild,
  publishIdentityBuild,
} from "../storage/identity-publisher.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { event } from "./fold-pages.ts";
import { foldRows } from "./fold-records.ts";
import { localIdentityCatalog, resetIdentityBuilds } from "./identity-build.ts";
import { withIssueArchive } from "./issue-archive.ts";
import { resetSentRows, sentRows } from "./projected-stream.ts";
import { addProject } from "./projects.ts";

const PEOPLE = 300;

export const publisher = <Value, Failure, Requirements>(
  run: (
    seq: ReturnType<typeof lakeSeqQuery>,
  ) => Effect.Effect<Value, Failure, Requirements>,
) =>
  withIssueArchive(
    Effect.flatMap(EventQuery, (query) => run(lakeSeqQuery(query))),
  );

export const withWriter = <Value, Failure, Requirements>(
  body: (writer: BuildWriter) => Effect.Effect<Value, Failure, Requirements>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      resetSentRows();
      resetIdentityBuilds();
      const catalog = localIdentityCatalog();
      catalog.install();
      return catalog;
    }),
    (catalog) => Effect.flatMap(catalog.writer(), body),
    (catalog) =>
      Effect.sync(() => {
        catalog.uninstall();
      }),
  );

let page = 0;

export const capture = (records: readonly StreamRecord[]) =>
  Effect.gen(function* () {
    page += 1;
    sentRows.push(...records);
    return yield* foldRows(page === 1 ? null : page - 1, page, records);
  });

export const startWithMergedPeople = Effect.gen(function* () {
  page = 0;
  yield* addProject("phc_a");
  yield* capture(
    Array.from({ length: PEOPLE }, (_unused, index) =>
      event(index + 1, "$identify", `u${index + 1}`, {
        $anon_distinct_id: `a${index + 1}`,
      }),
    ),
  );
  yield* capture([
    event(1001, "visit", "a1"),
    event(1002, "visit", "u1"),
    event(1003, "visit", "a2"),
    event(1004, "visit", "alone"),
  ]);
});

export const readLake = (query: string) =>
  withIssueArchive(readEvents(1, query).pipe(Effect.catchTags(LAKE_ANSWERS)));

export const visits = Effect.map(
  readLake(
    "SELECT distinct_id, person_key FROM events WHERE event = 'visit' ORDER BY uuid",
  ),
  ({ rows }) =>
    rows.map(
      (row) => `${String(row["distinct_id"])}=${String(row["person_key"])}`,
    ),
);

export const eraseEvents = (distinctId: string) =>
  Effect.gen(function* () {
    const fold = yield* Fold;
    return yield* fold.apply({
      _tag: "DeletePersons",
      projectId: 1,
      target: { distinctIds: [distinctId] },
      flags: { deleteEvents: true, deleteRecordings: false, keepPerson: false },
    });
  });

type Cut = "before" | "after";

const cutting =
  (cut: Cut) =>
  <Args extends readonly unknown[], Value, Failure>(
    call: (...args: Args) => Effect.Effect<Value, Failure>,
  ) =>
  (...args: Args): Effect.Effect<Value, Failure> =>
    cut === "before"
      ? Effect.die(new Error("cut"))
      : Effect.andThen(call(...args), Effect.die(new Error("cut")));

export const BUILD_STEPS = ["claimBatch", "recordPending", "promote"] as const;

export const cutBuilds = (step: (typeof BUILD_STEPS)[number], cut: Cut) =>
  Effect.updateService(IdentityBuilds, (builds) => {
    const cutAt = cutting(cut);
    return {
      claimBatch: { ...builds, claimBatch: cutAt(builds.claimBatch) },
      recordPending: { ...builds, recordPending: cutAt(builds.recordPending) },
      promote: { ...builds, promote: cutAt(builds.promote) },
    }[step];
  });

export const CANDIDATE_STEPS = [
  "start",
  "recordBase",
  "baseVerified",
  "claimCatchup",
  "recordCatchup",
  "catchupVerified",
  "swap",
  "endWorker",
] as const;

export const cutCandidates = (
  step: (typeof CANDIDATE_STEPS)[number],
  cut: Cut,
) =>
  Effect.updateService(IdentityCandidates, (candidates) => {
    const cutAt = cutting(cut);
    const all = { ...candidates, endWorker: () => Effect.void };
    return {
      start: { ...all, start: cutAt(all.start) },
      recordBase: { ...all, recordBase: cutAt(all.recordBase) },
      baseVerified: { ...all, baseVerified: cutAt(all.baseVerified) },
      claimCatchup: { ...all, claimCatchup: cutAt(all.claimCatchup) },
      recordCatchup: { ...all, recordCatchup: cutAt(all.recordCatchup) },
      catchupVerified: { ...all, catchupVerified: cutAt(all.catchupVerified) },
      swap: { ...all, swap: cutAt(all.swap) },
      endWorker: { ...all, endWorker: cutAt(candidates.endWorker) },
    }[step];
  });

const ANY = { rows: 1, bytes: 1e15, files: 1e6 };
export const VISITS = ["a1=d:u1", "u1=d:u1", "a2=d:u2", "alone=d:alone"];

export const publishBuild = (
  writer: BuildWriter,
  options: PublishOptions = {},
) => publisher((seq) => publishIdentityBuild(1, writer, seq, options));

export const publish = (writer: BuildWriter, options: PublishOptions = {}) =>
  Effect.map(publishBuild(writer, options), ({ kind }) => kind);

export const compactBuild = (
  writer: BuildWriter,
  options: PublishOptions = {},
) =>
  publisher((seq) =>
    compactIdentityBuild(1, writer, seq, { soft: ANY, ...options }),
  );

export const compact = (writer: BuildWriter, options: PublishOptions = {}) =>
  Effect.map(compactBuild(writer, options), ({ kind }) => kind);

export const published = (writer: BuildWriter) =>
  Effect.gen(function* () {
    yield* startWithMergedPeople;
    expect(yield* publish(writer)).toBe("published");
    yield* eraseEvents("a3");
    expect(yield* publish(writer)).toBe("published");
    expect(yield* visits).toEqual(VISITS);
  });

export const IMPATIENT: PublishOptions = { workerMs: 0, pendingTimeoutMs: 0 };

export const recover = (writer: BuildWriter) =>
  Effect.gen(function* () {
    const log = yield* IdentityLog;
    const candidates = yield* IdentityCandidates;
    for (let round = 0; round < 12; round += 1) {
      yield* publish(writer, IMPATIENT);
      yield* compact(writer, IMPATIENT);
      const state = yield* log.state(1);
      if (
        state?.published === state?.head &&
        (yield* candidates.read(1)) === undefined
      ) {
        return;
      }
    }
    throw new Error("the identity build never caught up");
  });
