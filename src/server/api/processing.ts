import { Effect } from "effect";

import { FoldStatus } from "../../fold/fold.ts";
import type { ProjectCaller } from "./envelope.ts";

export const processingAnswer = (
  _request: unknown,
  { projectId }: ProjectCaller["Service"],
) =>
  Effect.gen(function* () {
    const { lanes } = yield* (yield* FoldStatus).positions;
    return { late: lanes.some((lane) => lane.projectId === projectId) };
  });
