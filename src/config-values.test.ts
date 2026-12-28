import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";

import * as generated from "../config-values.gen.ts";
import { LAKE_NAMESPACE, LAKE_TABLE } from "./cloud/lake/events-table.ts";
import { STREAM_FIELDS } from "./server/storage/stream-record.ts";
import { cronOf } from "./stacks/cloudflare/jobs.ts";

const ALLOWED_IMPORTS: Readonly<Record<string, readonly string[]>> = {
  "everyapp.config.ts": ["./config-values.gen.ts"],
  "cloudflare.config.ts": ["./config-values.gen.ts", "./everyapp.config.ts"],
  "config-values.gen.ts": [],
};

const WORKER_ENTRIES =
  /^import \* as \w+ from "\.\/src\/(?:server|standalone)\.ts" with \{ type: "cf-worker" \};$/gmu;

const relativeImports = (source: string) =>
  [
    ...source
      .replaceAll(WORKER_ENTRIES, "")
      .matchAll(/\b(?:from|import)\s*\(?\s*"(?<specifier>\.[^"]*)"/gu),
  ].map((match) => match.groups?.["specifier"]);

layer(NodeServices.layer)("config-values.gen.ts", (it) => {
  it("holds the Worker's current values (run `pnpm config:values`)", () => {
    expect({ ...generated }).toEqual({
      LAKE_NAMESPACE,
      LAKE_TABLE,
      PROCESSING_CRON: cronOf("processing"),
      HOUSEKEEPING_CRON: cronOf("housekeeping"),
      STREAM_FIELDS,
    });
  });

  it.effect("is the only app module the config files import", () =>
    Effect.gen(function* test() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      for (const [file, allowed] of Object.entries(ALLOWED_IMPORTS)) {
        const source = yield* fs.readFileString(
          path.join(import.meta.dirname, "..", file),
        );
        expect({ file, imports: relativeImports(source) }).toEqual({
          file,
          imports: allowed,
        });
      }
    }),
  );
});
