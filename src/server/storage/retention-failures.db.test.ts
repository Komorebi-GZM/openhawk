import { expect } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import {
  dialectSql,
  onEachDatabase,
  portableSql,
} from "../testing/databases.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { addProject } from "../testing/projects.ts";
import { seedRecording } from "../testing/recordings.ts";
import { ReplayStore, bucketReplayStore } from "./replay-store.ts";
import { enforceRetention } from "./retention.ts";
import { SymbolStore, bucketSymbolStore } from "./symbol-store.ts";

const stores = Layer.mergeAll(
  Layer.succeed(ReplayStore, bucketReplayStore(memoryBucket())),
  Layer.succeed(SymbolStore, bucketSymbolStore(memoryBucket())),
);
const run = Effect.suspend(() => enforceRetention(new Date())).pipe(
  Effect.provide(stores),
);

const Count = Schema.Tuple([Schema.Struct({ count: Schema.NumberFromString })]);

const numbered = (table: string) =>
  Effect.map(
    portableSql(`select cast(count(*) as text) as count from ${table}`),
    (rows) => Schema.decodeUnknownSync(Count)(rows)[0].count,
  );

const refuseDeleting = (library: string) =>
  Effect.gen(function* () {
    yield* dialectSql({
      postgres: `create or replace function refuse_delete() returns trigger language plpgsql as
        $$ begin raise exception 'too slow'; end $$`,
      d1: "select 1",
    });
    const when = `old.snapshot_library = '${library}'`;
    yield* dialectSql({
      postgres: `create trigger refused before delete on session_recording_blocks
        for each row when (${when}) execute function refuse_delete()`,
      d1: `create trigger refused before delete on session_recording_blocks
        when ${when} begin select raise(abort, 'too slow'); end`,
    });
  });

const allowDeleting = dialectSql({
  postgres: "drop function if exists refuse_delete() cascade",
  d1: "drop trigger if exists refused",
});

onEachDatabase("Retention", (it) => {
  it.effect("goes on when one project's recordings can't be deleted", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* addProject("phc_b");
      yield* seedRecording("stuck", {
        start: "2026-01-01T00:00:00.000Z",
        blocks: [{}],
      });
      yield* seedRecording("other", {
        project: 2,
        start: "2026-01-01T00:00:00.000Z",
      });
      yield* refuseDeleting("posthog-js");
      expect(yield* run).toMatchObject({ recordings: 1 });
      expect(
        yield* portableSql("select session_id from session_recordings"),
      ).toEqual([{ session_id: "stuck" }]);
      expect(yield* numbered("basin_retention")).toBe(2);
      yield* allowDeleting;
      expect(yield* run).toMatchObject({ recordings: 1 });
      expect(yield* numbered("session_recordings")).toBe(0);
    }).pipe(Effect.ensuring(Effect.orDie(allowDeleting))),
  );

  it.effect("carries on with a recording's uploads where it stopped", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* seedRecording("long", {
        start: "2026-01-01T00:00:00.000Z",
        blocks: [{}],
      });
      const columns = `object_key, project_id, session_id, start_time, click_count,
        keypress_count, mouse_activity_count, console_log_count,
        console_warn_count, console_error_count, active_milliseconds,
        event_count, size, snapshot_source`;
      const copies = (uuid: string) => `insert into session_recording_blocks
        (${columns}, snapshot_library, uuid)
        with recursive numbers(n) as (select 1
          union all select n + 1 from numbers where n < 25000)
        select ${columns}, case when n = 25000 then 'last' else 'web' end, ${uuid}
        from numbers cross join session_recording_blocks b`;
      yield* dialectSql({
        postgres: copies(
          "('0193f6d2-0000-7000-9000-' || lpad(n::text, 12, '0'))::uuid",
        ),
        d1: copies("printf('0193f6d2-0000-7000-9000-%012d', n)"),
      });
      yield* refuseDeleting("last");
      expect(yield* run).toMatchObject({ recordings: 0 });
      expect(yield* numbered("session_recordings")).toBe(1);
      expect(yield* numbered("session_recording_blocks")).toBeLessThan(6000);
      yield* allowDeleting;
      expect(yield* run).toMatchObject({ recordings: 1 });
      expect(yield* numbered("session_recordings")).toBe(0);
      expect(yield* numbered("session_recording_blocks")).toBe(0);
    }).pipe(Effect.ensuring(Effect.orDie(allowDeleting))),
  );
});
