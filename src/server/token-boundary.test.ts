import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";

const TOKEN = "BASIN_TOKEN";

const code = (text: string): string =>
  text
    .replaceAll(/\/\*[\s\S]*?\*\//gu, "")
    .replaceAll(/(?<prefix>^|[^:])\/\/.*$/gmu, "$<prefix>");

layer(NodeServices.layer)(TOKEN, (it) => {
  it.effect("is the only lake token, read in one place", () =>
    Effect.gen(function* test() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const src = path.resolve(import.meta.dirname, "..");
      const sources = (yield* fs.readDirectory(src, {
        recursive: true,
      })).filter(
        (name) => /\.tsx?$/u.test(name) && !/\.test\.tsx?$/u.test(name),
      );
      const readers = (token: string) =>
        Effect.filter(sources, (name) =>
          Effect.map(fs.readFileString(path.join(src, name)), (text) =>
            code(text).includes(token),
          ),
        ).pipe(
          Effect.map((names) =>
            names.map((name) => name.replaceAll("\\", "/")).toSorted(),
          ),
        );
      expect(yield* readers(`Reflect.get(env, "${TOKEN}")`)).toEqual([
        "stacks/cloudflare/lake.ts",
      ]);
    }),
  );
});
