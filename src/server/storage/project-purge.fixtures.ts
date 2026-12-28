import type { IngestEvent } from "../ingest/envelope.ts";

let counter = 0;

export const purgeEvent = (
  token: string,
  name: string,
  properties: Record<string, unknown> = {},
): IngestEvent => {
  counter += 1;
  return {
    token,
    uuid: `0193f6d2-7c1e-7000-8000-${String(counter).padStart(12, "0")}`,
    event: name,
    distinctId: "user-1",
    properties,
    timestamp: "2026-12-07T12:00:00.000Z",
    receivedAt: "2026-12-07T12:00:01.000Z",
  };
};
