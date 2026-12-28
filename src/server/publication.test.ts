import { describe, expect, it } from "@effect/vitest";
import { Effect, Option } from "effect";

import type { LakeEnv } from "../cloud/lake/lake.ts";
import { cloudflareLake, configuredLake } from "../stacks/cloudflare/lake.ts";
import { setupRequired } from "./publication.ts";

const configured = (env: LakeEnv) =>
  Effect.runSync(configuredLake(env).pipe(Effect.provide(cloudflareLake)));

const bindings = {
  LAKE: {
    get: () => Promise.resolve(null),
    head: () => Promise.resolve(null),
  },
  LAKE_CATALOG: {
    accountId: "a",
    bucket: "b",
    warehouse: "w",
    catalogUri: "https://catalog.invalid",
    sqlUrl: "https://sql.invalid",
  },
  BASIN_TOKEN: "basin",
};

describe("installation readiness", () => {
  it("keeps requests paused until the deploy sets BASIN_TOKEN", () => {
    for (const env of [
      { ...bindings, BASIN_TOKEN: undefined },
      { ...bindings, BASIN_TOKEN: " " },
      { ...bindings, LAKE_CATALOG: undefined },
    ]) {
      expect(Option.isNone(configured(env))).toBe(true);
    }
    expect(Option.map(configured(bindings), (lake) => lake.token)).toEqual(
      Option.some("basin"),
    );
  });
  it("returns a retryable setup response without disclosing settings", async () => {
    const response = setupRequired();
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Retry-After")).toBe("60");
    expect(await response.json()).toEqual({ error: "app_needs_setup" });
  });
});
