import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Option, Path } from "effect";

const FORBIDDEN = [
  /^@effect\/sql-pg/u,
  /^drizzle-orm/u,
  /^@effect\/sql/u,
  /libpg-query/u,
  /^node:async_hooks$/u,
  /^pg$/u,
];
const IMPORT =
  /(?:^|[;\n])\s*(?<kind>import|export)\s+(?<type>type\s+)?(?:[^'";]*?\sfrom\s+)?["'](?<spec>[^"']+)["']|import\(\s*["'](?<dynamic>[^"']+)["']\s*\)/gu;
const EXTENSIONS = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"];

const leaks = Effect.fn("leaks")(function* leaks(roots: readonly string[]) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const src = path.resolve(import.meta.dirname, "..");

  const sources = (dir: string) =>
    Effect.map(
      fs.readDirectory(path.join(src, dir), { recursive: true }),
      (names) =>
        names
          .filter(
            (name) => /\.tsx?$/u.test(name) && !/\.test\.tsx?$/u.test(name),
          )
          .map((name) => path.join(src, dir, name)),
    );

  const isFile = (file: string) =>
    fs.stat(file).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false),
    );

  const resolved = Effect.fn("resolved")(function* resolved(
    from: string,
    spec: string,
  ) {
    let base: string | undefined;
    if (spec.startsWith("@/")) {
      base = path.join(src, spec.slice(2));
    } else if (spec.startsWith(".")) {
      base = path.resolve(path.dirname(from), spec);
    }
    if (base === undefined) {
      return Option.none<string>();
    }
    const stem = base.replace(/\.tsx?$/u, "");
    for (const candidate of [
      base,
      ...EXTENSIONS.map((extension) => `${stem}${extension}`),
    ]) {
      if (yield* isFile(candidate)) {
        return Option.some(candidate);
      }
    }
    return Option.none<string>();
  });

  const valueImports = (file: string) =>
    Effect.map(fs.readFileString(file), (text) =>
      [...text.matchAll(IMPORT)].flatMap(({ groups }) =>
        groups?.["type"] === undefined
          ? [groups?.["spec"] ?? groups?.["dynamic"] ?? ""]
          : [],
      ),
    );

  const starts = [
    ...(yield* sources("client")),
    ...(yield* sources("routes")),
    ...roots.map((root) => path.join(src, root)),
  ];
  const found: string[] = [];
  const seen = new Set<string>();
  const stack = starts.map((root) => ({
    path: root,
    via: [path.relative(src, root)],
  }));
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    if (seen.has(next.path)) {
      continue;
    }
    seen.add(next.path);
    for (const spec of yield* valueImports(next.path)) {
      const file = yield* resolved(next.path, spec);
      if (Option.isSome(file)) {
        stack.push({
          path: file.value,
          via: [...next.via, path.relative(src, file.value)],
        });
      } else if (FORBIDDEN.some((pattern) => pattern.test(spec))) {
        found.push([...next.via, spec].join(" -> "));
      }
    }
  }
  return found;
});

layer(NodeServices.layer)("the client bundle", (it) => {
  it.effect(
    "never pulls in Postgres, the SQL parser or Node-only modules",
    () =>
      Effect.gen(function* test() {
        expect(yield* leaks(["router.tsx"])).toEqual([]);
      }),
  );
});
