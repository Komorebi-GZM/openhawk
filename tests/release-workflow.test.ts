import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const PACKED = "1111111111111111111111111111111111111111";
const LATER = "2222222222222222222222222222222222222222";

const makeRelease = Effect.fn("makeRelease")(function* (gh: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workflow = yield* fs.readFileString(
    path.join(import.meta.dirname, "../.github/workflows/release.yml"),
  );
  const step =
    /- run: (?:\|\n)?(?<script>(?:(?!- run:)[^])*gh release create[^\n]*)/u.exec(
      workflow,
    )?.groups?.["script"];
  const folder = yield* fs.makeTempDirectoryScoped();
  const made = path.join(folder, "made");
  for (const [name, script] of [
    ["git", `echo ${PACKED}`],
    ["gh", `if [ "$1" = release ]; then echo "$@" > ${made}; else ${gh}; fi`],
  ] as const) {
    const file = path.join(folder, name);
    yield* fs.writeFileString(file, `#!/bin/sh\n${script}\n`);
    yield* fs.chmod(file, 0o755);
  }
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const code = yield* spawner.exitCode(
    ChildProcess.make("bash", ["-e", "-c", step ?? "exit 9"], {
      env: { PATH: `${folder}:/usr/bin:/bin`, TAG: "v1.2.0" },
    }),
  );
  return { code: Number(code), made: yield* fs.exists(made) };
}, Effect.scoped);

describe("the release workflow", () => {
  it.live.each([
    ["still points to the packed commit", `echo ${PACKED}`, true],
    ["moved while the file was built", `echo ${LATER}`, false],
    ["was deleted", "exit 1", false],
  ] as const)("makes a draft only if the tag %s: %s", ([, gh, made]) =>
    Effect.gen(function* () {
      const answer = yield* makeRelease(gh);
      expect(answer.made).toBe(made);
      expect(answer.code === 0).toBe(made);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
