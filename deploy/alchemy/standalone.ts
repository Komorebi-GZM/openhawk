import { parseEnv } from "node:util";

import { Config, ConfigProvider, Effect, FileSystem } from "effect";

import { ScriptFailure, runCommand } from "../../scripts/script-main.ts";
import { forwarding } from "../../src/server/forward/settings.ts";
import { erasingPaused } from "../../src/server/storage/erasing-pause.ts";
import { installSettings, workerSettings } from "./settings.ts";

const SETTINGS_FILE = ".env.standalone";
const OPTIONS = new Set(["--force", "--yes"]);
const STACK = "deploy/alchemy/alchemy.run.ts";

const required = Config.all({
  install: installSettings,
  accountId: Config.NonEmptyString("CLOUDFLARE_ACCOUNT_ID"),
  apiToken: Config.Redacted("CLOUDFLARE_API_TOKEN"),
});

const readSettings = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(SETTINGS_FILE).pipe(
    Effect.mapError(
      () =>
        new ScriptFailure({
          message: `Put your settings in ${SETTINGS_FILE} first.`,
        }),
    ),
  );
  const file = Object.fromEntries(
    Object.entries(parseEnv(text)).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, value]],
    ),
  );
  if (file["POSTGRES_DATABASE_URL"] !== undefined) {
    return yield* new ScriptFailure({
      message: `${SETTINGS_FILE}: remove POSTGRES_DATABASE_URL. OpenHawk only runs on Postgres with EveryApp.`,
    });
  }
  const [settings, worker] = yield* Effect.all([
    required,
    workerSettings,
    forwarding,
    erasingPaused,
  ]).pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(file))),
    Effect.mapError(
      ({ message }) =>
        new ScriptFailure({ message: `${SETTINGS_FILE}: ${message}` }),
    ),
  );
  const env = { ...file, ...worker };
  return { env, settings };
});

const requireKnownOptions = (options: readonly string[]) => {
  const unknown = options.filter((option) => !OPTIONS.has(option));
  return unknown.length === 0
    ? Effect.void
    : Effect.fail(
        new ScriptFailure({
          message: `Unknown option ${unknown.join(" ")}. Use --force or --yes.`,
        }),
      );
};

export const standalone = Effect.fn("standalone")(function* standalone(
  command: string,
  options: readonly string[],
) {
  yield* requireKnownOptions(options);
  const { env, settings } = yield* readSettings;
  const run = (
    args: readonly string[],
    extra: Readonly<Record<string, string>> = {},
  ) => runCommand("pnpm", ["exec", ...args], { ...env, ...extra });
  const build = run(["vite", "build", "--mode", "install"], {
    CLOUDFLARE_API_TOKEN: "",
  });

  const apply = ["alchemy", "deploy", STACK, ...options];

  switch (command) {
    case "deploy": {
      yield* build;
      return yield* run(apply);
    }
    case "unlock": {
      return yield* run(["node", "deploy/alchemy/unlock.ts"]);
    }
    case "destroy": {
      const forget = `alchemy state teardown --backend cloudflare --name ${settings.install.name}-state`;
      yield* run(["alchemy", "destroy", STACK, ...options]);
      return yield* run([...forget.split(" "), ...options]);
    }
    default: {
      return yield* new ScriptFailure({
        message: `Unknown command "${command}". Use deploy, unlock or destroy.`,
      });
    }
  }
});
