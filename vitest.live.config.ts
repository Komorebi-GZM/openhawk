import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    include: ["src/**/*.live.test.ts"],
    env: { TZ: "UTC" },
  },
});
