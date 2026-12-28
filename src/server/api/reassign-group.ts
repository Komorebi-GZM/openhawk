import { Effect, Option, Schema } from "effect";

import { Fold } from "../../fold/fold.ts";
import type { Caller } from "./auth.ts";
import { invalidInput, permissionDenied } from "./errors.ts";
import { isAdmin } from "./project-update.ts";

const decode = Schema.decodeUnknownOption(
  Schema.Struct({
    index: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
    from: Schema.String,
    to: Schema.String,
    discard_old_profiles: Schema.Literal(true),
  }),
);

export const reassignGroup = (
  caller: Caller,
  projectId: number,
  value: unknown,
) =>
  Effect.gen(function* () {
    if (!isAdmin(caller)) {
      return yield* permissionDenied(
        "Only project admins can reassign a group type.",
      );
    }
    const input = decode(value);
    if (Option.isNone(input)) {
      return yield* invalidInput("Invalid group reassignment.");
    }
    const { index, from, to } = input.value;
    if (
      from === to ||
      to.trim() === "" ||
      to.length > 400 ||
      from.length > 400 ||
      !to.isWellFormed() ||
      !from.isWellFormed() ||
      to.includes("\0") ||
      from.includes("\0")
    ) {
      return yield* invalidInput("Invalid group type.");
    }
    const fold = yield* Fold;
    const outcome = yield* fold.apply({
      _tag: "ReassignGroup",
      projectId,
      index,
      from,
      to,
    });
    if (outcome === "ProjectUnavailable") {
      return yield* invalidInput("Project unavailable.");
    }
    if (outcome === "NotCurrent") {
      return yield* invalidInput(
        "Check the current group name and choose an unused replacement.",
      );
    }
    return outcome;
  });
