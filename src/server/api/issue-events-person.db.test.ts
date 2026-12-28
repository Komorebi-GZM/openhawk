import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import type { IngestEvent } from "../ingest/envelope.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import { resetSentRows } from "../testing/projected-stream.ts";
import { NO_PERSON } from "./issue-events-schemas.ts";
import {
  callEvents,
  decodeEvents,
  exception,
  KEY,
  onlyIssue,
  query,
  sinkLayer,
  write,
} from "./issues.test-support.ts";

const personless = (event: IngestEvent): IngestEvent => ({
  ...event,
  distinctId: "stranger",
  properties: { ...event.properties, $process_person_profile: false },
});

beforeEach(() =>
  Effect.gen(function* reset() {
    resetSentRows();
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, session_recordings, api_keys, error_issues, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name) values ('phc_test', 'test')",
    );
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'test', '${yield* hashedKey(KEY)}')`,
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(Layer.mergeAll(sinkLayer, adminLayer, testApp), {
  excludeTestServices: true,
})("error tracking issue events", (it) => {
  it.effect(
    "asks a key for error tracking access too, as PostHog does (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/posthog/api/query.py#L250-L261)",
    () =>
      Effect.gen(function* test() {
        yield* write([exception("load")]);
        const { id } = yield* onlyIssue;
        const statusWith = (scopes: string) =>
          Effect.andThen(
            query(`update api_keys set scopes = '{${scopes}}'`),
            Effect.map(callEvents(id), ({ status }) => status),
          );
        expect(yield* statusWith("query:read")).toBe(403);
        expect(yield* statusWith("query:read,error_tracking:read")).toBe(200);
      }),
  );

  it.effect("names the person of each issue event", () =>
    Effect.gen(function* test() {
      const person = "6f1c2a4e-0b7d-4e55-9a51-2f0c3d4e5a61";
      yield* query(
        `insert into persons (id, project_id, properties, root_distinct_id, root_generation, is_identified)
         values ('${person}', 1, '{"email": "ada@example.com"}', 'user-1', 0, true)`,
      );
      yield* query(
        `insert into person_distinct_ids (project_id, distinct_id, person_id)
         values (1, 'user-1', '${person}'), (1, 'device-1', '${person}')`,
      );
      yield* write([
        exception("load", "boom", "2026-12-07T12:00:00Z"),
        personless(exception("load", "boom", "2026-12-07T13:00:00Z")),
      ]);
      const { id } = yield* onlyIssue;
      const { results } = decodeEvents((yield* callEvents(id)).body);
      expect(
        results.map(([{ distinct_id }, named]) => ({ distinct_id, named })),
      ).toEqual([
        {
          distinct_id: "stranger",
          named: { id: NO_PERSON, display_name: "stranger" },
        },
        {
          distinct_id: "user-1",
          named: { id: person, display_name: "ada@example.com" },
        },
      ]);
    }),
  );

  it.effect(
    "leaves out the person for events received before their profile was erased",
    () =>
      Effect.gen(function* test() {
        const person = "8a2d4c6e-1f3b-4d5a-8c7e-9b0a1c2d3e4f";
        yield* query(
          `insert into persons (id, project_id, properties, root_distinct_id, root_generation, is_identified)
           values ('${person}', 1, '{"email": "new@example.com"}', 'user-1', 1, true)`,
        );
        yield* query(
          `insert into person_distinct_ids (project_id, distinct_id, person_id)
           values (1, 'user-1', '${person}')`,
        );
        yield* query(
          `insert into basin_erasure (project_id, distinct_id, profiles_through, profile_generation, retired_through, retired_keys)
           values (1, 'user-1', '2026-12-07T12:30:00Z', 1, ARRAY['2026-12-07T12:30:00Z'::timestamptz], ARRAY['retired-key'])`,
        );
        yield* write([
          exception("load", "boom", "2026-12-07T12:00:00Z"),
          exception("load", "boom", "2026-12-07T13:00:00Z"),
        ]);
        const { id } = yield* onlyIssue;
        const { results } = decodeEvents((yield* callEvents(id)).body);
        expect(results.map(([, named]) => named.display_name)).toEqual([
          "new@example.com",
          "user-1",
        ]);
      }),
  );
});
