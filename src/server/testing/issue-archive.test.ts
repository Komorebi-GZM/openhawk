import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HttpClient } from "effect/http";

import { runLakeQuery } from "../../cloud/lake/lake-sql.ts";
import { issueQuery } from "../api/basin-events.ts";
import { scopedEvents } from "../storage/basin-reader.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { issueArchive } from "./issue-archive.ts";

it.effect(
  "runs the scoped SQL through the archive client, before aggregating visible issues",
  () =>
    Effect.gen(function* test() {
      const sample: StreamRecord = {
        project_id: 1,
        uuid: "one",
        event: "$exception",
        distinct_id: "O'Brien",
        properties: "{}",
        timestamp: "2026-12-07T12:00:00.000Z",
        received_at: "2026-12-07T12:00:00.000Z",
        session_id: null,
        fingerprint: "key",
        kind: "event",
        request_index: 0,
      };
      const client = issueArchive([
        sample,
        { ...sample, received_at: "2026-12-08T00:00:00.000Z" },
        { ...sample, uuid: "two", distinct_id: "bob" },
        { ...sample, uuid: "three", project_id: 2 },
        { ...sample, uuid: "four", kind: "recording" },
        {
          ...sample,
          uuid: "five",
          distinct_id: "bob",
          timestamp: "2025-01-01T00:00:00.000Z",
        },
      ]);
      const query = scopedEvents(
        1,
        [
          {
            distinct_id: sample.distinct_id,
            cutoff: "2026-12-07T12:00:00.000000Z",
            floor: "2026-12-01T00:00:00.000000Z",
            days: 30,
            expired: null,
            incarnation: "1",
          },
        ],
        issueQuery({}),
      );
      const result = yield* runLakeQuery(client.lake, query).pipe(
        Effect.provideService(HttpClient.HttpClient, client.client),
      );
      expect(result.rows).toEqual([
        {
          fingerprint: "key",
          occurrences: 1,
          properties: "{}",
        },
      ]);
    }),
);
