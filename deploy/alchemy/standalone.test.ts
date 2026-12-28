import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import {
  ConfigProvider,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Sink,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { loadEnv } from "vite";
import { vi } from "vitest";

import cloudflareConfig from "../../cloudflare.config.ts";
import * as standaloneEntrypoint from "../../src/standalone.ts";
import { standalone } from "./standalone.ts";

vi.mock("../../src/server.ts", () => ({ default: {} }));
vi.mock("../../src/standalone.ts", () => ({ default: {} }));

const FILE = {
  ALCHEMY_STAGE: "staging",
  STANDALONE_HOSTNAME: "staging.example.com",
  ACCESS_ALLOWED_EMAILS: "owner@example.com",
  CLOUDFLARE_ACCOUNT_ID: "staging-account",
  CLOUDFLARE_API_TOKEN: "staging-token",
};

const SHELL = {
  ALCHEMY_STAGE: "production",
  STANDALONE_HOSTNAME: "production.example.com",
  ACCESS_ALLOWED_EMAILS: "owner@example.com",
  CLOUDFLARE_ACCOUNT_ID: "production-account",
  CLOUDFLARE_API_TOKEN: "production-token",
  FORWARD_TO: "https://production.example.com",
  PAUSE_ERASING: "true",
};

const contents = (settings: Readonly<Record<string, string>>) =>
  Object.entries(settings)
    .map(([name, value]) => `${name}="${value}"\n`)
    .join("");

const run = Effect.fn("run")(function* run(
  command: string,
  {
    file = contents(FILE),
    failing = "",
    options = [],
  }: {
    readonly file?: string;
    readonly failing?: string;
    readonly options?: readonly string[];
  } = {},
) {
  const started: {
    readonly line: string;
    readonly env: Readonly<Record<string, string | undefined>>;
  }[] = [];
  const spawner = ChildProcessSpawner.make((child) =>
    Effect.sync(() => {
      if (!ChildProcess.isStandardCommand(child)) {
        throw new Error("Expected one command, not a pipeline.");
      }
      const line = [
        child.command,
        ...child.args.filter((arg) => typeof arg === "string"),
      ].join(" ");
      started.push({ line, env: { ...SHELL, ...child.options.env } });
      const code = ChildProcessSpawner.ExitCode(
        failing !== "" && line.includes(failing) ? 1 : 0,
      );
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(code),
        exitStatus: Effect.succeed({ _tag: "Exited", code }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );
  const exit = yield* standalone(command, options).pipe(
    Effect.provide(
      Layer.mergeAll(
        FileSystem.layerNoop({ readFileString: () => Effect.succeed(file) }),
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ConfigProvider.layer(ConfigProvider.fromUnknown(SHELL)),
      ),
    ),
    Effect.exit,
  );
  return { exit, started };
});

describe("standalone commands", () => {
  it.effect(
    "run every step on the install in .env.standalone, whatever the shell exports",
    () =>
      Effect.gen(function* () {
        for (const command of ["deploy", "unlock", "destroy"]) {
          const { exit, started } = yield* run(command);
          expect(Exit.isSuccess(exit)).toBe(true);
          expect(started.length).toBeGreaterThan(0);
          for (const { line, env } of started) {
            expect(env).toMatchObject(
              line.includes("vite") ? { ALCHEMY_STAGE: "staging" } : FILE,
            );
          }
        }
      }),
  );

  it.effect("build with a blank token, so Vite doesn't load the real one", () =>
    Effect.gen(function* () {
      const { started } = yield* run("deploy");
      const build = started.find(({ line }) => line.includes("vite"));
      expect(build?.env["CLOUDFLARE_API_TOKEN"]).toBe("");
    }),
  );

  it.effect("build the standalone Worker without its settings file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(`${directory}/.env.standalone`, contents(FILE));
      const { started } = yield* run("deploy");
      const build = started.find(({ line }) => line.includes("vite"));
      const mode = /--mode (?<mode>\S+)/u.exec(build?.line ?? "")?.groups?.[
        "mode"
      ];
      expect(loadEnv(mode ?? "", directory, "CLOUDFLARE_")).toEqual({});
      const { worker } = cloudflareConfig({
        mode: mode ?? "",
        isPreview: false,
      });
      expect(worker.entrypoint).toBe(standaloneEntrypoint);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("leave out FORWARD_TO and PAUSE_ERASING from the shell", () =>
    Effect.gen(function* () {
      const { started } = yield* run("deploy");
      const apply = started.find(({ line }) => line.includes("alchemy"));
      expect(apply?.env).toMatchObject({ FORWARD_TO: "", PAUSE_ERASING: "" });
    }),
  );

  it.effect("pass on FORWARD_TO and PAUSE_ERASING from .env.standalone", () =>
    Effect.gen(function* () {
      const optional = {
        FORWARD_TO: "https://staging.example.com",
        PAUSE_ERASING: "true",
      };
      const { exit, started } = yield* run("deploy", {
        file: contents({ ...FILE, ...optional }),
      });
      expect(Exit.isSuccess(exit)).toBe(true);
      const apply = started.find(({ line }) => line.includes("alchemy"));
      expect(apply?.env).toMatchObject(optional);
    }),
  );

  it.effect("start nothing with a setting the Worker would refuse", () =>
    Effect.gen(function* () {
      for (const wrong of [
        { FORWARD_TO: "https://us.i.example.com/capture" },
        { PAUSE_ERASING: "yes" },
      ]) {
        const { exit, started } = yield* run("deploy", {
          file: contents({ ...FILE, ...wrong }),
        });
        expect(Exit.isFailure(exit), JSON.stringify(wrong)).toBe(true);
        expect(started).toEqual([]);
      }
    }),
  );

  it.effect("destroy forgets only the state of the install it deleted", () =>
    Effect.gen(function* () {
      const { started } = yield* run("destroy");
      expect(started.at(-1)?.line).toContain("--name staging-state");

      const stopped = yield* run("destroy", { failing: "alchemy destroy" });
      expect(Exit.isFailure(stopped.exit)).toBe(true);
      expect(stopped.started.map(({ line }) => line).join()).not.toContain(
        "teardown",
      );
    }),
  );

  it.effect("start nothing when given a Postgres database", () =>
    Effect.gen(function* () {
      const { exit, started } = yield* run("deploy", {
        file: contents({
          ...FILE,
          POSTGRES_DATABASE_URL: "postgresql://user:pw@db.example.com/postgres",
        }),
      });
      expect(Exit.isFailure(exit)).toBe(true);
      expect(started).toEqual([]);
    }),
  );

  it.effect("unlock without a build or a deploy", () =>
    Effect.gen(function* () {
      const { exit, started } = yield* run("unlock");
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(started.map(({ line }) => line)).toEqual([
        "pnpm exec node deploy/alchemy/unlock.ts",
      ]);
    }),
  );

  it.effect("start nothing when given an option they can't honour", () =>
    Effect.gen(function* () {
      for (const option of ["--env-file=.env.other", "--stage", "--dry-run"]) {
        for (const command of ["deploy", "unlock", "destroy"]) {
          const { exit, started } = yield* run(command, { options: [option] });
          expect(Exit.isFailure(exit), option).toBe(true);
          expect(started).toEqual([]);
        }
      }
      const { exit } = yield* run("deploy", { options: ["--force", "--yes"] });
      expect(Exit.isSuccess(exit)).toBe(true);
    }),
  );

  it.effect("start nothing when a setting is only in the shell", () =>
    Effect.gen(function* () {
      for (const name of Object.keys(FILE)) {
        const file = contents(
          Object.fromEntries(
            Object.entries(FILE).filter(([each]) => each !== name),
          ),
        );
        const { exit, started } = yield* run("deploy", { file });
        expect(Exit.isFailure(exit), name).toBe(true);
        expect(started, name).toEqual([]);
      }
    }),
  );
});
