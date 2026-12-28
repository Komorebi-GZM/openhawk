import { Effect } from "effect";

import { requireScope } from "./auth.ts";
import type { ProjectCaller } from "./envelope.ts";
import { eventsQueryAnswer } from "./events-query.ts";
import { issueEventsAnswer } from "./issue-events.ts";
import { settingsProblem } from "./query-settings.ts";
import type { QueryBody } from "./request-bodies.ts";
import { sqlAnswer } from "./sql.ts";
import { trendsAnswer } from "./trends.ts";

export const queryAnswer = (
  { payload }: { readonly payload: typeof QueryBody.Type },
  project: ProjectCaller["Service"],
) =>
  Effect.gen(function* () {
    const { query } = payload;
    if (query.kind === "ErrorTrackingIssueEventsQuery") {
      yield* requireScope(project.caller, "error_tracking:read");
    }
    const problem = yield* settingsProblem(payload, project.timezone);
    if (problem !== undefined) {
      return yield* problem;
    }
    if (query.kind === "TrendsQuery") {
      return yield* trendsAnswer(query, project);
    }
    if (query.kind === "ErrorTrackingIssueEventsQuery") {
      return yield* issueEventsAnswer(query, project);
    }
    if (query.kind === "EventsQuery") {
      return yield* eventsQueryAnswer(query, project);
    }
    return yield* sqlAnswer(query, project);
  });
