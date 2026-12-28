import tsConfigPaths from "vite-tsconfig-paths";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [tsConfigPaths()],
  test: {
    include: [
      "src/**/*.test.ts",
      "scripts/**/*.test.ts",
      "deploy/**/*.test.ts",
      "tests/*.test.ts",
    ],
    exclude: [
      ...configDefaults.exclude,
      "**/*.db.test.ts",
      "**/*.live.test.ts",
    ],
    env: { TZ: "UTC" },
  },
});
