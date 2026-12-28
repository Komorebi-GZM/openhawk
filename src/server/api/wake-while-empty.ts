import { Effect } from "effect";

import { WakeFold } from "../storage/fold-runner.ts";
import type { Caller } from "./auth.ts";

export const wantsWholeList = ({ searchParams }: URL) =>
  [...searchParams].every(
    ([name, value]) =>
      name === "limit" || (name === "offset" && Number(value) === 0),
  );

export const wakeWhileEmpty = (
  caller: Pick<Caller, "key">,
  wholeListIsEmpty: boolean,
) =>
  caller.key === null && wholeListIsEmpty
    ? Effect.flatten(WakeFold)
    : Effect.void;
