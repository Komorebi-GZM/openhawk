import { PgClient } from "@effect/sql-pg";
import { Cause, Data, Effect, Exit, Result } from "effect";
import { Statement } from "effect/sql";

import { IDENTITY_BUILD_RELATION } from "../storage/identity-build-rows.ts";
import type { BuildWriter } from "../storage/identity-build.ts";
import type { LakeSeqQuery } from "../storage/identity-log.ts";
import type { TestServices } from "./admin-database.ts";
import { databaseOn } from "./admin-database.ts";

export type CompactStep =
  | "claim"
  | "base-write"
  | "base-record"
  | "base-verify"
  | "catchup-claim"
  | "catchup-write"
  | "catchup-record"
  | "catchup-verify"
  | "swap";

export interface Faults {
  readonly afterWrite?: Effect.Effect<void, unknown, TestServices>;
  readonly beforeSwap?: Effect.Effect<void, unknown, TestServices>;
  readonly crashAt?: CompactStep;
  readonly claimAs?: { readonly projectId: number; readonly buildId: string };
}

class Crash extends Data.TaggedError("Crash")<{ readonly step: CompactStep }> {}

const PENDING_RECORD =
  /update\s+basin_identity_state\s+s\s+set\s+pending_id\b/iu;
const BASE_RECORD =
  /update\s+basin_identity_candidates\s+set\s+stage\s*=\s*'base'/iu;
const CATCHUP_RECORD =
  /update\s+basin_identity_candidates\s+set\s+pending_batch\s*=/iu;
const SWAP =
  /update\s+basin_identity_state\s+s\s+set\s+build_id\s*=\s*c\.build_id/iu;
const CLAIMED = /insert\s+into\s+basin_identity_builds\b[^']*'candidate'/iu;
const CATCHUP_CLAIMED =
  /update\s+basin_identity_candidates\s+set\s+claimed\s*=/iu;
const PROBE = /\bas\s+build_rows\b.*\bbatch\s*<=\s*(?<batch>\d+)/isu;

const untransformed: Statement.Transformer = (statement) =>
  Effect.succeed(statement);

const probeBatch = (query: string) => {
  const match = PROBE.exec(query);
  return match?.groups === undefined
    ? undefined
    : Number(match.groups["batch"]);
};

export const withFaults = <Value, Failure>(
  writer: BuildWriter,
  lake: LakeSeqQuery,
  faults: Faults,
  call: (
    writer: BuildWriter,
    lake: LakeSeqQuery,
  ) => Effect.Effect<Value, Failure, TestServices>,
) =>
  Effect.gen(function* faulted() {
    const sql = yield* PgClient.PgClient;
    const { afterWrite, beforeSwap, crashAt, claimAs } = faults;
    const unfired = new Set(
      Object.entries(faults)
        .filter(([, value]) => value !== undefined)
        .map(([key]) => key),
    );
    let crashNextStatement = false;
    let renameNextStatement = false;
    let crashNextProbe = false;
    const crash = (step: CompactStep) =>
      Effect.suspend(() => {
        unfired.delete("crashAt");
        return Effect.die(new Crash({ step }));
      });
    const pause = (
      key: keyof Faults,
      effect: Effect.Effect<void, unknown, TestServices>,
    ) =>
      Effect.suspend(() => {
        unfired.delete(key);
        return effect.pipe(
          Effect.provide(databaseOn(sql)),
          Effect.provideService(Statement.CurrentTransformer, untransformed),
          Effect.orDie,
        );
      });
    const rename = (projectId: number, buildId: string) =>
      pause(
        "claimAs",
        sql`
          with old as (
            select build_id from basin_identity_candidates where project_id = ${projectId}
          ), renamed as (
            update basin_identity_candidates set build_id = ${buildId}
            where project_id = ${projectId}
          )
          update basin_identity_builds b set build_id = ${buildId}
          from old where b.project_id = ${projectId} and b.build_id = old.build_id
        `.pipe(Effect.asVoid),
      );
    const transformer: Statement.Transformer = (statement) =>
      Effect.gen(function* transform() {
        const [text] = statement.compile(true);
        if (crashNextStatement && crashAt !== undefined) {
          return yield* crash(crashAt);
        }
        if (renameNextStatement && claimAs !== undefined) {
          renameNextStatement = false;
          yield* rename(claimAs.projectId, claimAs.buildId);
        }
        const records = [PENDING_RECORD, BASE_RECORD, CATCHUP_RECORD].some(
          (pattern) => pattern.test(text),
        );
        if (afterWrite !== undefined && records) {
          yield* pause("afterWrite", afterWrite);
        }
        if (beforeSwap !== undefined && SWAP.test(text)) {
          yield* pause("beforeSwap", beforeSwap);
        }
        if (
          (crashAt === "base-record" && BASE_RECORD.test(text)) ||
          (crashAt === "catchup-record" && CATCHUP_RECORD.test(text)) ||
          (crashAt === "swap" && SWAP.test(text))
        ) {
          return yield* crash(crashAt);
        }
        crashNextStatement ||=
          (crashAt === "claim" && CLAIMED.test(text)) ||
          (crashAt === "catchup-claim" && CATCHUP_CLAIMED.test(text));
        crashNextProbe ||=
          (crashAt === "base-verify" && BASE_RECORD.test(text)) ||
          (crashAt === "catchup-verify" && CATCHUP_RECORD.test(text));
        renameNextStatement ||= claimAs !== undefined && CLAIMED.test(text);
        return statement;
      });
    const faultyWriter: BuildWriter = {
      ...writer,
      append: (rows) =>
        Effect.tap(writer.append(rows), () =>
          (crashAt === "base-write" && rows.some((row) => row.batch === 0)) ||
          (crashAt === "catchup-write" && rows.some((row) => row.batch > 0))
            ? crash(crashAt)
            : Effect.void,
        ),
    };
    const faultyLake: LakeSeqQuery = (queryOf) => {
      const batch = probeBatch(queryOf(IDENTITY_BUILD_RELATION));
      return crashNextProbe &&
        crashAt !== undefined &&
        batch !== undefined &&
        (crashAt === "base-verify" ? batch === 0 : batch > 0)
        ? crash(crashAt)
        : lake(queryOf);
    };
    const exit = yield* Effect.exit(
      call(faultyWriter, faultyLake).pipe(
        Effect.provideService(Statement.CurrentTransformer, transformer),
      ),
    );
    if (Exit.isSuccess(exit) && unfired.size > 0) {
      return yield* Effect.die(
        new Error(`faults never fired: ${[...unfired].join(", ")}`),
      );
    }
    return yield* exit;
  });

export const crashOf = <Value, Failure, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>,
) =>
  Effect.map(Effect.exit(effect), (exit) => {
    if (Exit.isSuccess(exit)) {
      return "no crash";
    }
    const defect = Cause.findDefect(exit.cause);
    return Result.isSuccess(defect) && defect.success instanceof Crash
      ? defect.success.step
      : Cause.pretty(exit.cause);
  });
