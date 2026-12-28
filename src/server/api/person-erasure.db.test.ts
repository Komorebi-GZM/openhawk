import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { enforceRetention } from "../storage/retention.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import {
  countVisible,
  visibleIssues,
  fixtureIds,
  idOf,
} from "../testing/erased-issues.ts";
import { withIssueArchive } from "../testing/issue-archive.ts";
import {
  ANON,
  bucket,
  call as request,
  count,
  event,
  objectsOf,
  personIdOf,
  query,
  resetPersons,
  retentionStores,
  sinkLayer,
  snapshot,
  write,
} from "../testing/persons-fixture.ts";
import { resetSentRows } from "../testing/projected-stream.ts";

beforeEach(() => Effect.andThen(Effect.sync(resetSentRows), resetPersons));
const call = (...args: Parameters<typeof request>) =>
  withIssueArchive(request(...args));
const crash = (distinctId: string, message: string, at: string) => ({
  ...event("$exception", distinctId, {
    $exception_list: [{ type: "Error", value: message }],
    $exception_fingerprint: message === "solo" ? "solo" : "shared",
  }),
  timestamp: at,
});

const crashIn = (
  fingerprint: string,
  distinctId: string,
  type: string,
  at: string,
) => ({
  ...event("$exception", distinctId, {
    $exception_list: [
      {
        type,
        value: `${distinctId} broke${fingerprint === "roundtrip" ? "\n" : ""}`,
      },
    ],
    $exception_fingerprint: fingerprint,
    fixture: fingerprint,
  }),
  timestamp: at,
});

const routeLayer = Layer.merge(adminLayer, testApp);

layer(routeLayer, { excludeTestServices: true })("person deletion", (it) => {
  it.effect("deletes a person with their events and recordings", () =>
    Effect.gen(function* test() {
      const id = yield* personIdOf("user-1");
      const deleted = yield* call(
        `/1/persons/${id}/?delete_events=true&delete_recordings=true`,
        { method: "DELETE" },
      );
      expect(deleted).toEqual({ status: 202, body: undefined });
      expect(yield* countVisible(ANON, "user-1")).toBe(0);
      expect(yield* count("session_recordings where session_id = 's1'")).toBe(
        0,
      );
      expect(objectsOf("s1")).toEqual([]);
      expect(
        yield* count(
          `person_distinct_ids where distinct_id in ('${ANON}', 'user-1')`,
        ),
      ).toBe(0);
      expect(yield* countVisible("user-2")).toBe(1);
      expect(yield* count("session_recordings where session_id = 's2'")).toBe(
        1,
      );
      expect(objectsOf("s2")).toHaveLength(1);
      expect(
        (yield* call(`/1/persons/${id}/`, { method: "DELETE" })).status,
      ).toBe(404);
    }),
  );

  it.effect(
    "deletes all of a person's recording objects in bulk calls of at most 1000 keys",
    () =>
      Effect.gen(function* test() {
        const sessions = Array.from(
          { length: 30 },
          (_item, index) => `bulk${index}`,
        );
        yield* write(
          sessions.map((sessionId) =>
            event("$snapshot", "user-1", snapshot(sessionId)),
          ),
          { replay: true },
        ).pipe(Effect.provide(sinkLayer));
        for (const sessionId of sessions) {
          for (let block = 1; block < 40; block += 1) {
            const time = String(block).padStart(13, "0");
            bucket.objects.set(
              `p/1/s/${sessionId}/${time}-${time}-x.jsonl`,
              "",
            );
          }
        }
        bucket.calls.deletes.length = 0;
        const id = yield* personIdOf("user-1");
        const deleted = yield* call(
          `/1/persons/${id}/?delete_recordings=true`,
          { method: "DELETE" },
        );
        expect(deleted.status).toBe(202);
        expect(bucket.calls.deletes).toEqual([1000, 201]);
        expect(sessions.flatMap((sessionId) => objectsOf(sessionId))).toEqual(
          [],
        );
        expect(objectsOf("s1")).toEqual([]);
        expect(objectsOf("s2")).toHaveLength(1);
      }),
  );

  it.effect(
    "keeps events unless delete_events is present, and the person with keep_person",
    () =>
      Effect.gen(function* test() {
        const id = yield* personIdOf("user-1");
        yield* call(`/1/persons/${id}/`, { method: "DELETE" });
        expect(yield* countVisible("user-1")).toBe(2);
        expect(yield* count("persons")).toBe(1);

        const other = yield* personIdOf("user-2");
        yield* call(`/1/persons/${other}/?keep_person&delete_events=false`, {
          method: "DELETE",
        });
        expect(yield* countVisible("user-2")).toBe(0);
        expect(yield* count("persons")).toBe(1);
      }),
  );

  it.effect("bulk deletes by distinct id and reports counts", () =>
    Effect.gen(function* test() {
      const response = yield* call("/1/persons/bulk_delete/", {
        method: "POST",
        body: {
          distinct_ids: [ANON, "user-2", "nobody"],
          delete_events: true,
        },
      });
      expect(response).toEqual({
        status: 202,
        body: {
          persons_found: 2,
          persons_deleted: 2,
          persons_queued_for_deletion: 0,
          events_queued_for_deletion: true,
          recordings_queued_for_deletion: false,
          deletion_errors: [],
        },
      });
      expect(yield* countVisible()).toBe(0);
      expect(yield* count("persons")).toBe(0);
      expect(yield* count("session_recordings")).toBe(2);
      expect(bucket.objects.size).toBe(2);
    }),
  );

  it.effect(
    "erases the rows when R2 fails partway, and the scheduled run deletes the objects left",
    () =>
      Effect.gen(function* test() {
        for (let block = 1; block <= 1500; block += 1) {
          const time = String(block).padStart(13, "0");
          bucket.objects.set(`p/1/s/s1/${time}-${time}-x.jsonl`, "");
        }
        const id = yield* personIdOf("user-1");
        bucket.control.deletesLeft = 1;
        const erased = yield* call(`/1/persons/${id}/?delete_recordings`, {
          method: "DELETE",
        });
        expect(erased.status).toBe(202);
        expect(yield* count("session_recordings where session_id = 's1'")).toBe(
          0,
        );
        expect(yield* count("persons")).toBe(1);
        expect(objectsOf("s1").length).toBeGreaterThan(0);
        expect(
          yield* count(
            "replay_erasures where session_id = 's1' and erased_at is null",
          ),
        ).toBe(1);
        yield* query(
          "update session_recordings set retention_period_days = 36500",
        );
        const enforce = enforceRetention(new Date()).pipe(
          Effect.provide(retentionStores),
        );
        expect((yield* enforce).erasedRecordings).toBe(0);
        expect(
          yield* count(
            "replay_erasures where session_id = 's1' and erased_at is null",
          ),
        ).toBe(1);
        bucket.control.deletesLeft = Number.POSITIVE_INFINITY;
        expect((yield* enforce).erasedRecordings).toBe(1);
        expect(objectsOf("s1")).toEqual([]);
        expect(objectsOf("s2")).toHaveLength(1);
        expect(yield* count("replay_erasures where erased_at is null")).toBe(0);
      }),
  );

  it.effect(
    "bulk deletes the events and recordings of a requested distinct id no person holds (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/posthog/api/person.py#L1278-L1292)",
    () =>
      Effect.gen(function* test() {
        yield* write(
          [
            event("$pageview", "ghost", { $process_person_profile: false }),
            event("$snapshot", "ghost", snapshot("s3")),
          ],
          { replay: true },
        ).pipe(Effect.provide(sinkLayer));
        const user2 = yield* personIdOf("user-2");
        yield* call(`/1/persons/${user2}/`, { method: "DELETE" });
        const response = yield* call("/1/persons/bulk_delete/", {
          method: "POST",
          body: {
            distinct_ids: ["ghost", "user-2"],
            delete_events: true,
            delete_recordings: true,
          },
        });
        expect(response).toMatchObject({
          status: 202,
          body: { persons_found: 0, events_queued_for_deletion: false },
        });
        expect(yield* countVisible("ghost", "user-2")).toBe(0);
        expect(
          yield* count("session_recordings where session_id in ('s2', 's3')"),
        ).toBe(0);
        expect([...objectsOf("s2"), ...objectsOf("s3")]).toEqual([]);
        expect(yield* countVisible("user-1")).toBe(2);
        expect(objectsOf("s1")).toHaveLength(1);
      }),
  );

  it.effect(
    "keeps a recording another person began, and erases one the person began with the other's snapshots, as PostHog does (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/products/session_replay/backend/queries/session_replay_events.py#L809)",
    () =>
      Effect.gen(function* test() {
        yield* write(
          [
            event("$snapshot", "user-2", snapshot("s1")),
            event("$snapshot", "user-1", snapshot("s2")),
          ],
          { replay: true },
        ).pipe(Effect.provide(sinkLayer));
        const response = yield* call("/1/persons/bulk_delete/", {
          method: "POST",
          body: { distinct_ids: ["user-2"], delete_recordings: true },
        });
        expect(response.status).toBe(202);
        expect(yield* count("session_recordings where session_id = 's1'")).toBe(
          1,
        );
        expect(objectsOf("s1")).toHaveLength(2);
        expect(yield* count("session_recordings where session_id = 's2'")).toBe(
          0,
        );
        expect(objectsOf("s2")).toEqual([]);
      }),
  );

  it.effect(
    "recounts the issues of erased exceptions, drops emptied ones and renames the rest from a remaining exception",
    () =>
      Effect.gen(function* test() {
        yield* write([
          crash("user-1", "user-1@example.com failed", "2026-12-07T10:00:00Z"),
          crash("user-2", "user-2 failed", "2026-12-07T11:00:00Z"),
          crash("user-2", "again", "2026-12-07T13:00:00Z"),
          crash("user-1", "solo", "2026-12-07T09:00:00Z"),
        ]).pipe(Effect.provide(sinkLayer));
        const id = yield* personIdOf("user-1");
        yield* call(`/1/persons/${id}/?delete_events`, { method: "DELETE" });
        const issues = (yield* visibleIssues).map(
          ({ description, occurrences, first_seen }) => ({
            description,
            occurrences,
            first_seen,
          }),
        );
        expect(issues).toEqual([
          {
            description: "user-2 failed",
            occurrences: 2,
            first_seen: "2026-12-07T10:00:00Z",
          },
        ]);
      }),
  );
});

layer(routeLayer, { excludeTestServices: true })(
  "person deletion of edited issues",
  (it) => {
    it.effect(
      "keeps an issue's edited name and description, an explicit null included, when erasure renames it",
      () =>
        Effect.gen(function* test() {
          yield* write(
            ["edited", "renamed", "roundtrip", "untouched"].flatMap(
              (fingerprint) => [
                crashIn(
                  fingerprint,
                  "user-1",
                  "RangeError",
                  "2026-12-07T10:00:00Z",
                ),
                crashIn(
                  fingerprint,
                  "user-2",
                  "TypeError",
                  "2026-12-07T11:00:00Z",
                ),
              ],
            ),
          ).pipe(Effect.provide(sinkLayer));
          const edits = [
            ["edited", "PATCH", { name: "Checkout crash", description: null }],
            ["renamed", "PATCH", { name: "Only renamed" }],
            [
              "roundtrip",
              "PUT",
              {
                status: "resolved",
                name: "RangeError",
                description: "user-1 broke\n",
              },
            ],
          ] as const;
          for (const [fingerprint, method, body] of edits) {
            const patched = yield* call(
              `/1/error_tracking/issues/${yield* idOf(fingerprint)}/`,
              { method, body },
            );
            expect(patched.status).toBe(200);
          }
          const id = yield* personIdOf("user-1");
          yield* call(`/1/persons/${id}/?delete_events`, { method: "DELETE" });
          const labels = yield* fixtureIds;
          const issues = (yield* visibleIssues)
            .map(({ id: issueId, name, description, occurrences }) => ({
              fingerprint: labels.get(issueId) ?? "",
              name,
              description,
              occurrences,
            }))
            .toSorted((left, right) =>
              left.fingerprint.localeCompare(right.fingerprint),
            );
          expect(issues).toEqual([
            {
              fingerprint: "edited",
              name: "Checkout crash",
              description: null,
              occurrences: 1,
            },
            {
              fingerprint: "renamed",
              name: "Only renamed",
              description: "user-2 broke",
              occurrences: 1,
            },
            {
              fingerprint: "roundtrip",
              name: "TypeError",
              description: "user-2 broke\n",
              occurrences: 1,
            },
            {
              fingerprint: "untouched",
              name: "TypeError",
              description: "user-2 broke",
              occurrences: 1,
            },
          ]);
        }),
    );
  },
);
