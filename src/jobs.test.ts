import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { vi } from "vitest";

import cloudflareConfig from "../cloudflare.config.ts";
import { HOUSEKEEPING_CRON, PROCESSING_CRON } from "../config-values.gen.ts";
import type { Firing, JobsUnderTest } from "./jobs.contract.ts";
import { jobsContract } from "./jobs.contract.ts";
import { triggered } from "./stacks/cloudflare/jobs.ts";

vi.mock("./server.ts", () => ({ default: {} }));
vi.mock("./standalone.ts", () => ({ default: {} }));

const SCHEDULED = [PROCESSING_CRON, HOUSEKEEPING_CRON];

const fieldMatches = (field: string, value: number) => {
  if (field === "*") {
    return true;
  }
  if (field.startsWith("*/")) {
    return value % Number(field.slice(2)) === 0;
  }
  return Number(field) === value;
};

const cronMatches = (cron: string, at: Date) => {
  const fields = cron.split(" ");
  const values = [
    at.getUTCMinutes(),
    at.getUTCHours(),
    at.getUTCDate(),
    at.getUTCMonth() + 1,
    at.getUTCDay(),
  ];
  return (
    fields.length === values.length &&
    fields.every((field, index) => fieldMatches(field, values[index] ?? -1))
  );
};

const cronTriggers: JobsUnderTest = {
  fired: (from, minutes) =>
    Effect.forEach(
      Array.from(
        { length: minutes },
        (_item, index) => new Date(from.getTime() + index * 60_000),
      ).flatMap((at) =>
        SCHEDULED.filter((cron) => cronMatches(cron, at)).map((cron) => ({
          cron,
          scheduledTime: at.getTime(),
        })),
      ),
      (trigger) =>
        Effect.map(triggered(trigger), ({ job, at }): Firing => ({
          job,
          at: at.toISOString(),
        })),
    ).pipe(Effect.orDie),
};

describe.each([["Cron Triggers", cronTriggers]])(
  "Jobs on %s",
  (_name, under) => {
    jobsContract(under);
  },
);

describe("Cron Triggers", () => {
  it.effect("refuses a trigger whose cron names no job", () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(
        triggered({ cron: "*/5 * * * *", scheduledTime: 0 }),
      );
      expect(refused.message).toBe("Unknown scheduled trigger");
    }),
  );
});

describe("cloudflare.config.ts", () => {
  it("schedules every job's cron", () => {
    const { worker } = cloudflareConfig({
      mode: "development",
      isPreview: false,
    });
    expect(worker.triggers).toEqual(
      SCHEDULED.map((schedule) => ({ type: "scheduled", schedule })),
    );
  });
});
