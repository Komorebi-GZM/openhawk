import * as Alchemist from "alchemy/Alchemist";
import { Console, Effect } from "effect";

import { runScript, ScriptFailure } from "../../scripts/script-main.ts";
import stack from "./alchemy.run.ts";
import { installName } from "./settings.ts";
import { unlock } from "./unlocking.ts";

runScript(
  Effect.gen(function* () {
    const stage = yield* installName;
    const state = yield* Alchemist.State.store({
      type: "configured",
      entrypoint: "deploy/alchemy/alchemy.run.ts",
      stage,
    });
    const saved = yield* unlock(state, { stack: stack.stackName, stage });
    if (saved === 0) {
      return yield* new ScriptFailure({
        message: `There is nothing to unlock. No deploy of ${stage} saved anything.`,
      });
    }
    return yield* Console.log(
      `${stage} can be deleted now. Run pnpm standalone destroy to delete it, or pnpm standalone deploy to protect it again.`,
    );
  }).pipe(Effect.scoped, Effect.provide(Alchemist.layer())),
);
