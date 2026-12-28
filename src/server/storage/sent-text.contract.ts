import { expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { largeTitleQuery } from "../api/basin-events.ts";
import { truncatedText } from "../api/issue-event-fields.ts";
import { sentTextQuery } from "../api/issue-sent-text.ts";
import { scopedIn } from "./basin-scope.ts";
import type { OpenEvents } from "./event-query.contract.ts";

const AT = "2026-12-08T10:00:00.000000Z";
const FENCE = {
  floor: "2026-01-01T00:00:00.000000Z",
  expired: null,
  days: 365,
  distinct_id: null,
  cutoff: null,
  incarnation: "1",
};
const LONG = `\n 🦔 "é"\\ ${"x🦔".repeat(150_000)}\u00A0`;
const MESSAGES = [LONG, "\tdisk's full\r\n", "x".repeat(300)];
const LONG_TITLE = "é".repeat(200);
const EVENTS = [
  ...MESSAGES.map((message) => ({ $exception_values: [message, "two"] })),
  { $exception_values: ["untold"], $issue_description: "The card's declined" },
  { $exception_values: ["untold"], $issue_description: LONG_TITLE },
  { $exception_values: ["not a title"], $issue_description: 5 },
];

const recordsOf = (fingerprintOf: (index: number) => string) =>
  EVENTS.map((properties, index) => ({
    project_id: 1,
    uuid: `00000000-0000-4000-8000-00000000000${index}`,
    event: "$exception",
    distinct_id: "ana",
    properties: JSON.stringify(properties),
    timestamp: AT,
    received_at: AT,
    session_id: null,
    fingerprint: fingerprintOf(index),
    kind: "event" as const,
    request_index: 0,
  }));

export const sentTextContract = (open: OpenEvents) => {
  it.effect("recognizes an event's text, whole and shortened", () =>
    Effect.gen(function* () {
      const { project, query } = yield* open(recordsOf(() => "disk"));
      const isFound = (sent: string) =>
        Effect.map(
          query.run(
            scopedIn(query.engine)("events")(
              project,
              [FENCE],
              sentTextQuery(
                query.engine,
                { lower: AT, upper: AT },
                "disk",
                "description",
                sent,
              ),
              { personKeys: [] },
            ),
          ),
          ({ rows }) => rows.length === 1,
        );
      for (const shown of [
        LONG.trim(),
        truncatedText(LONG, 300).trim(),
        "disk's full",
        "x".repeat(300),
        "The card's declined",
        `${"é".repeat(126)}...`,
        "not a title",
      ]) {
        expect(yield* isFound(shown), shown.slice(0, 300)).toBe(true);
      }
      for (const typed of [
        "two",
        "untold",
        LONG_TITLE,
        `${"é".repeat(12)}...`,
        "5",
        "disk",
        "Disk's full",
        "x".repeat(299),
        `${LONG.trim().slice(0, -1)}y`,
        truncatedText(`${LONG}x`, 300).trim(),
        `${"x".repeat(272)}… [truncated from 300 chars]`,
      ]) {
        expect(yield* isFound(typed), typed.slice(0, 300)).toBe(false);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("reads the title of a large event without the rest", () =>
    Effect.gen(function* () {
      const { project, query } = yield* open(recordsOf(String));
      const { rows } = yield* query.run(
        scopedIn(query.engine)("events")(
          project,
          [FENCE],
          largeTitleQuery(query.engine, { lower: AT, upper: AT }, ["0", "4"]),
          { personKeys: [] },
        ),
      );
      const untitled = { issueName: null, types: null };
      expect(rows).toHaveLength(2);
      expect(rows).toContainEqual({
        ...untitled,
        fingerprint: "0",
        issueDescription: null,
        values: JSON.stringify(LONG),
      });
      expect(rows).toContainEqual({
        ...untitled,
        fingerprint: "4",
        issueDescription: LONG_TITLE,
        values: '"untold"',
      });
    }).pipe(Effect.scoped),
  );
};
