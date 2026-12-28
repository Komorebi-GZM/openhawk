import { Effect } from "effect";

import { Purge } from "../../purge/purge.ts";
import { conflict } from "./errors.ts";

export const refuseOutdated = Effect.flatMap(Purge, ({ outdated }) =>
  Effect.flatMap(outdated, (refused) =>
    refused
      ? Effect.fail(
          conflict(
            "This database was updated by a newer version of OpenHawk. Update again, then delete.",
          ),
        )
      : Effect.void,
  ),
);
