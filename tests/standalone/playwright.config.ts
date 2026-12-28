import { NodeServices } from "@effect/platform-node";
import { defineConfig } from "@playwright/test";
import { Effect, Path } from "effect";

import { OPENHAWK_PORT, OPENHAWK_URL } from "../endpoints.ts";

const repoRoot = Path.Path.use((path) =>
  path.fromFileUrl(new URL("../..", import.meta.url)),
).pipe(Effect.provide(NodeServices.layer), Effect.runSync);
const TEST_ONLY_DEV_REGISTRY = `${repoRoot}/.cloudflare/test-registry-standalone-${OPENHAWK_PORT}`;

export default defineConfig({
  outputDir: "../../test-results/standalone",
  testDir: ".",
  timeout: 90_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: {
    cwd: repoRoot,
    command: "node --env-file-if-exists=.env.local tests/standalone/server.ts",
    url: `${OPENHAWK_URL}/static/array.js`,
    env: { CLOUDFLARE_DEV_REGISTRY_PATH: TEST_ONLY_DEV_REGISTRY },
    reuseExistingServer: false,
    timeout: 120_000,
    gracefulShutdown: { signal: "SIGINT", timeout: 10_000 },
  },
});
