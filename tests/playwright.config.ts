import { NodeServices } from "@effect/platform-node";
import { defineConfig } from "@playwright/test";
import { Effect, Path } from "effect";

import { DevDatabase } from "../dev/dev-database.ts";
import { OPENHAWK_PORT, OPENHAWK_URL } from "./endpoints.ts";

const repoRoot = Path.Path.use((path) =>
  path.fromFileUrl(new URL("..", import.meta.url)),
).pipe(Effect.provide(NodeServices.layer), Effect.runSync);
const onD1 = Effect.runSync(DevDatabase) === "d1";
const TEST_ONLY_DEV_REGISTRY = `${repoRoot}/.cloudflare/test-registry-${OPENHAWK_PORT}`;

export default defineConfig({
  outputDir: "../test-results",
  testDir: ".",
  testMatch: "**/*.spec.ts",
  testIgnore: [
    "forward/**",
    "standalone/**",
    ...(onD1 ? ["postgres-*.spec.ts", "server-errors.spec.ts"] : []),
  ],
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
    command: "node --env-file-if-exists=.env.local tests/e2e-server.ts",
    url: `${OPENHAWK_URL}/`,
    env: { CLOUDFLARE_DEV_REGISTRY_PATH: TEST_ONLY_DEV_REGISTRY },
    reuseExistingServer: false,
    timeout: 120_000,
    gracefulShutdown: { signal: "SIGINT", timeout: 10_000 },
  },
});
