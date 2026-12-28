import { Context, Data, Effect, Layer, Record } from "effect";

import { LakeSetup } from "../../cloud/lake/lake.ts";
import type { Job } from "../../jobs.ts";
import { JOBS } from "../../jobs.ts";
import { runProcessing } from "../../server/scheduled.ts";
import { EventQuery } from "../../server/storage/event-query.ts";
import { EventTables } from "../../server/storage/event-tables.ts";
import { lakeSeqQuery } from "../../server/storage/identity-log.ts";
import { eraseThroughObject } from "./event-eraser.ts";
import { housekeepingThroughObject } from "./housekeeping-runner.ts";
import { Lake } from "./lake.ts";
import { jobServices } from "./services.ts";

export const cronOf = (job: Job) => {
  const minutes = JOBS[job].everyMinutes;
  return minutes === 1 ? "* * * * *" : `*/${minutes} * * * *`;
};

type Trigger = Pick<ScheduledController, "cron" | "scheduledTime">;

class UnknownTrigger extends Data.TaggedError("UnknownTrigger") {
  public override readonly message = "Unknown scheduled trigger";
}

export const triggered = ({ cron, scheduledTime }: Trigger) => {
  const job = Record.keys(JOBS).find((name) => cronOf(name) === cron);
  if (job === undefined) {
    return Effect.fail(new UnknownTrigger());
  }
  return Effect.succeed({ job, at: new Date(scheduledTime) });
};

export const cronTrigger = (controller: Trigger, env: Env) =>
  Effect.gen(function* () {
    const lake = (yield* Lake).setup(env);
    if (LakeSetup.$is("PartlySetUp")(lake)) {
      yield* Effect.logError("The lake is only partly set up, so no job runs", {
        missing: lake.missing,
      });
    }
    if (!LakeSetup.$is("Ready")(lake)) {
      return;
    }
    const { job, at } = yield* triggered(controller);
    if (job === "housekeeping") {
      yield* housekeepingThroughObject(env.BASIN_FOLD, at).pipe(
        Effect.ensuring(eraseThroughObject(env.BASIN_FOLD, at)),
      );
      return;
    }
    const services = yield* Layer.build(jobServices(env, lake.resources));
    yield* runProcessing(at, env, {
      seqs: lakeSeqQuery(yield* EventQuery),
      identityBuilds: Context.get(services, EventTables).identityBuilds,
    }).pipe(Effect.provideContext(services));
  }).pipe(Effect.scoped);
