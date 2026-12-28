import { Effect } from "effect";
import { expect, test } from "effect-playwright/test";
import { SecureRandom } from "effect/crypto";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { LAKE_STAND_IN_URL } from "./endpoints.ts";
import { E2EProject, e2eProject, lakeRows } from "./openhawk.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

interface Sent {
  readonly at: number;
  readonly stamp: string;
}

const dayText = (ms: number) => new Date(ms).toISOString().slice(0, 10);

const append = Effect.fn("append")(function* append(sent: readonly Sent[]) {
  const project = yield* E2EProject;
  const rows = [];
  for (const item of sent) {
    rows.push({
      project_id: project.id,
      uuid: yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()),
      event: "$pageview",
      distinct_id: "stamped",
      timestamp: new Date(item.at).toISOString(),
      received_at: new Date().toISOString(),
      properties: JSON.stringify({ timestamp: item.stamp }),
      kind: "event",
      session_id: null,
      request_index: 0,
    });
  }
  const response = yield* HttpClient.execute(
    HttpClientRequest.post(`${LAKE_STAND_IN_URL}/append`).pipe(
      HttpClientRequest.bodyJsonUnsafe(rows),
    ),
  ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
  yield* response.text;
});

test.describe(() => {
  test.layer(e2eProject("e2e"))((it) => {
    it.describe("the time range of a HawkQL query", () => {
      it.effect(
        "a filter on a property named timestamp keeps older events the event time filter allows",
        () =>
          Effect.gen(function* run() {
            const now = Date.now();
            const sent: Sent[] = [
              { at: now - 5 * DAY, stamp: dayText(now - DAY) },
              { at: now - 5 * DAY + HOUR, stamp: dayText(now - 4 * DAY) },
              { at: now - 2 * HOUR, stamp: dayText(now - DAY) },
            ];
            yield* append(sent);
            const since = dayText(now - 2 * DAY);
            const from = dayText(now - 6 * DAY);
            const found = yield* lakeRows(
              `SELECT count() AS matched FROM events properties
               WHERE properties.timestamp >= '${since}' AND timestamp >= '${from}'`,
            );
            const fromMs = Date.parse(`${from}T00:00:00Z`);
            const expected = sent.filter(
              (item) => item.stamp >= since && item.at >= fromMs,
            ).length;
            expect(found).toEqual([{ matched: expected }]);
          }),
      );
    });
  });
});
