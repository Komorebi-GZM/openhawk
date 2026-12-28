import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { HttpClient } from "effect/http";

import { EventQuery } from "../storage/event-query.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { call, dialectSql, onEachDatabase } from "../testing/databases.ts";
import { eraseEvents } from "../testing/identity-lake.ts";
import { archiveQuery, issueArchive } from "../testing/issue-archive.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { addProject } from "../testing/projects.ts";

const KEY = "phx_many_sessions";
const RECORDINGS = 1200;
const UNRECORDED = 10_000;
const TEST_TIMEOUT_MS = 120_000;
const replays = bucketReplayStore(memoryBucket());

const Listing = Schema.Struct({
  results: Schema.Array(Schema.Struct({ id: Schema.String })),
  has_next: Schema.Boolean,
  next_cursor: Schema.optionalKey(Schema.String),
});

const viewed = (session: string, distinctId = "user"): StreamRecord => ({
  kind: "event",
  project_id: 1,
  uuid: crypto.randomUUID(),
  event: "$pageview",
  distinct_id: distinctId,
  properties: "{}",
  timestamp: new Date(Date.now() - 3_600_000).toISOString(),
  received_at: new Date().toISOString(),
  session_id: session,
  request_index: 0,
});

const VIEWED = Array.from(
  { length: RECORDINGS / 2 },
  (_unused, at) => `rec-${2 * (at + 1)}`,
);

const seeded = <Requirements = never>(
  beforeRead: (
    read: number,
  ) => Effect.Effect<unknown, unknown, Requirements> = () => Effect.void,
) =>
  Effect.gen(function* () {
    yield* addProject("phc_many");
    yield* addKey(KEY);
    yield* dialectSql({
      postgres: `insert into session_recordings (project_id, session_id, distinct_id, first_timestamp, last_timestamp, first_received_at)
      select 1, 'rec-' || n, case when n = 3 then 'silent' else 'user' end,
        now() - n * interval '1 minute', now() - n * interval '1 minute', now()
      from generate_series(1, ${RECORDINGS}) n`,
      d1: `insert into session_recordings (project_id, session_id, distinct_id, first_timestamp, last_timestamp, first_received_at)
      with recursive numbers(n) as (select 1
        union all select n + 1 from numbers where n < ${RECORDINGS})
      select 1, 'rec-' || n, case when n = 3 then 'silent' else 'user' end,
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || n || ' minutes'),
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || n || ' minutes'),
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      from numbers`,
    });
    const lake = issueArchive([
      ...Array.from({ length: UNRECORDED }, (_unused, at) =>
        viewed(`unrecorded-${at}`),
      ),
      viewed("rec-2", "leaver"),
      ...VIEWED.slice(1).map((session) => viewed(session)),
    ]);
    const services = yield* Effect.context<Requirements>();
    let reads = 0;
    const archive = archiveQuery({
      ...lake,
      client: HttpClient.make((request) => {
        reads += 1;
        return beforeRead(reads).pipe(
          Effect.provideContext(services),
          Effect.orDie,
          Effect.andThen(lake.client.execute(request)),
        );
      }),
    });
    return (params: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        const search = new URLSearchParams({
          events: JSON.stringify([{ id: "$pageview", type: "events" }]),
        });
        for (const [name, value] of Object.entries(params)) {
          search.set(
            name,
            typeof value === "string" ? value : JSON.stringify(value),
          );
        }
        const { status, body } = yield* call(
          `/api/projects/1/session_recordings/?${search}`,
          { headers: { authorization: `Bearer ${KEY}` } },
          { replays },
        ).pipe(Effect.provideService(EventQuery, archive));
        expect(status, JSON.stringify(body)).toBe(200);
        const page = yield* Schema.decodeUnknownEffect(Listing)(body);
        return { ...page, ids: page.results.map(({ id }) => id) };
      });
  });

onEachDatabase("Recordings filtered by an event 10,000 sessions have", (it) => {
  it.effect(
    "are all listed, in order, page by page",
    () =>
      Effect.gen(function* () {
        const list = yield* seeded();
        const first = yield* list({ limit: 250 });
        const second = yield* list({ limit: 250, after: first.next_cursor });
        const third = yield* list({ limit: 250, after: second.next_cursor });
        expect([...first.ids, ...second.ids, ...third.ids]).toEqual(VIEWED);
        expect(third.has_next).toBe(false);
        expect((yield* list({ limit: 20, offset: 550 })).ids).toEqual(
          VIEWED.slice(550, 570),
        );
        expect((yield* list({ limit: 3, order_direction: "ASC" })).ids).toEqual(
          VIEWED.toReversed().slice(0, 3),
        );
      }),
    TEST_TIMEOUT_MS,
  );

  it.effect(
    "leave out an event that is deleted while they are searched",
    () =>
      Effect.gen(function* () {
        const list = yield* seeded((read) =>
          read === 3 ? eraseEvents("leaver") : Effect.void,
        );
        expect((yield* list({ limit: 300 })).ids).toEqual(VIEWED.slice(1, 301));
      }),
    TEST_TIMEOUT_MS,
  );

  it.effect(
    "can be narrowed to some sessions, or widened with a property",
    () =>
      Effect.gen(function* () {
        const list = yield* seeded();
        expect(
          (yield* list({ session_ids: ["rec-1199", "rec-1200", "rec-2"] })).ids,
        ).toEqual(["rec-1200", "rec-2"]);
        expect(
          (yield* list({
            operand: "OR",
            properties: [
              { type: "person", key: "distinct_id", value: "silent" },
            ],
            limit: 4,
          })).ids,
        ).toEqual(["rec-2", "rec-3", "rec-4", "rec-6"]);
      }),
    TEST_TIMEOUT_MS,
  );
});
