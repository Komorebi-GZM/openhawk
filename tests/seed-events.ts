import { randomUUID } from "node:crypto";

import { Effect } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { LAKE_STAND_IN_URL } from "./endpoints.ts";
import { E2EProject } from "./openhawk.ts";

export const lakeEvent = (
  name: string,
  distinctId: string,
  timestamp: string,
  url: string,
  personless = false,
) =>
  Effect.gen(function* insertEvent() {
    const project = yield* E2EProject;
    const properties = {
      $current_url: url,
      ...(personless ? { $process_person_profile: false } : {}),
    };

    const response = yield* HttpClient.execute(
      HttpClientRequest.post(`${LAKE_STAND_IN_URL}/append`).pipe(
        HttpClientRequest.bodyJsonUnsafe([
          {
            project_id: project.id,
            uuid: randomUUID(),
            event: name,
            distinct_id: distinctId,
            timestamp: new Date(timestamp).toISOString(),
            received_at: new Date().toISOString(),
            properties: JSON.stringify(properties),
            kind: "event",
            session_id: null,
            request_index: 0,
          },
        ]),
      ),
    ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    yield* response.text;
  });
