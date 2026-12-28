import { Config, Effect, Option } from "effect";
import { afterAll, beforeAll, describe, vi } from "vitest";

import { liveCredentials, liveLake } from "./live-lake.ts";
import type * as StandIn from "./query-stand-in.ts";

vi.mock("./query-stand-in.ts", async (original) => {
  const standIn = await original<typeof StandIn>();
  const { runOnLiveLake } = await import("./live-run.ts");
  return {
    ...standIn,
    runOnStandIn: runOnLiveLake(standIn.STAND_IN_PROJECT),
  };
});

const PROVISION_MS = 10 * 60_000;
const TEARDOWN_MS = 15 * 60_000;
const TEST_MS = 20 * 60_000;
const SEAM = /\b(?:runOnStandIn|QUERY_ENGINES)\b/u;

const sources = import.meta.glob<string>(
  ["./**/*.test.ts", "!./**/*.live.test.ts"],
  {
    query: "?raw",
    import: "default",
  },
);
const suites = import.meta.glob(["./**/*.test.ts", "!./**/*.live.test.ts"]);

const live = Option.isSome(Effect.runSync(Config.option(liveCredentials)));

vi.setConfig({ testTimeout: TEST_MS, maxConcurrency: 1000 });

describe
  .runIf(live)
  .concurrent("query tests on a live Basin lake", async () => {
    if (!live) {
      return;
    }
    beforeAll(() => liveLake.context(), PROVISION_MS);
    afterAll(() => liveLake.dispose(), TEARDOWN_MS);
    const paths = await Promise.all(
      Object.entries(sources).map(async ([path, source]) =>
        SEAM.test(await source()) ? [path] : [],
      ),
    );
    await Promise.all(paths.flat().flatMap((path) => suites[path]?.() ?? []));
  });
