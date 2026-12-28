import { Effect, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { E2EProject, OPENHAWK_URL } from "./openhawk.ts";

const IssueEvents = Schema.Struct({
  results: Schema.Array(Schema.Tuple([Schema.Unknown, Schema.Unknown])),
});

export const issueEvents = Effect.fn("issueEvents")(function* issueEvents(
  issueId: string,
) {
  const project = yield* E2EProject;
  const response = yield* HttpClient.execute(
    HttpClientRequest.post(
      `${OPENHAWK_URL}/api/projects/${project.id}/query`,
    ).pipe(
      HttpClientRequest.bearerToken(project.apiKey),
      HttpClientRequest.bodyJsonUnsafe({
        query: {
          kind: "ErrorTrackingIssueEventsQuery",
          issueId,
          source: {
            kind: "EventsQuery",
            event: "$exception",
            select: ["*", "person_display_name"],
            where: [`issue_id = toUUID('${issueId}')`],
          },
        },
      }),
    ),
  );
  const { results } = yield* Schema.decodeUnknownEffect(IssueEvents)(
    yield* response.json,
  );
  return results.map(([event]) => event);
});
