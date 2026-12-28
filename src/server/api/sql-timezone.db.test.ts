import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { recordingsByDay } from "../../shared/recordings-by-day.ts";
import { freshQueryCache } from "../hawkql/execute.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { testApp } from "../testing/app.ts";
import { dataFusionForSqlite } from "../testing/datafusion-sqlite.ts";
import {
  bucket,
  event,
  query,
  resetPersons,
  sinkLayer,
  write,
} from "../testing/persons-fixture.ts";
import { resetSentRows, sentRows } from "../testing/projected-stream.ts";
import { hawkqlSyntax, withSqlArchive } from "../testing/sql-archive.ts";

const replays = bucketReplayStore(bucket);
const decodeRows = Schema.decodeUnknownSync(
  Schema.Struct({ results: Schema.Array(Schema.Array(Schema.Unknown)) }),
);

beforeEach(() =>
  Effect.gen(function* () {
    resetSentRows();
    yield* resetPersons;
  }),
);

const sqlReader = () => {
  const queryCache = freshQueryCache();
  return (text: string) =>
    Effect.gen(function* () {
      const sent = app.call(
        "/api/projects/1/query/",
        {
          method: "POST",
          headers: { authorization: "Bearer phx_test_key" },
          body: JSON.stringify({ query: { kind: "HogQLQuery", query: text } }),
        },
        { database: adminLayer, replays, queryCache },
      );
      const answer = yield* withSqlArchive(sent, sentRows, undefined, (sql) =>
        dataFusionForSqlite(hawkqlSyntax(sql)),
      );
      expect(answer.status, answer.text).toBe(200);
      return decodeRows(answer.body).results;
    });
};

const setTimezone = (timezone: string) =>
  query(
    `update projects set settings = settings || '{"timezone": "${timezone}"}' where id = 1`,
  );

const setWeekStart = (day: 0 | 1) =>
  query(
    `update projects set settings = settings || '{"timezone": "UTC", "week_start_day": ${day}}' where id = 1`,
  );

const zoned = (columns: string) =>
  `select ${columns} from events where event = 'zoned'`;

const sent = (user: string, time: string) => ({
  ...event("zoned", user),
  timestamp: `2026-12-08T${time}Z`,
});

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "SQL in a project's timezone",
  (it) => {
    it.effect("follows the setting, also when it changes", () =>
      Effect.gen(function* test() {
        yield* write([
          {
            ...event("zoned", "zoned-user"),
            timestamp: "2026-12-08T03:30:00.000Z",
          },
        ]).pipe(Effect.provide(sinkLayer));
        const read = sqlReader();
        const seen = [];
        for (const timezone of [
          "UTC",
          "America/New_York",
          "Asia/Kolkata",
          "UTC",
        ]) {
          yield* setTimezone(timezone);
          seen.push([
            ...(yield* read(zoned("timestamp"))),
            ...(yield* read(zoned("toDate(timestamp), toHour(timestamp)"))),
          ]);
        }
        const utc = [
          [expect.stringMatching(/^2026-12-08T03:30:00(?:\.0+)?Z$/u)],
          ["2026-12-08", 3],
        ];
        expect(seen).toEqual([
          utc,
          [
            [expect.stringMatching(/^2026-12-07T22:30:00(?:\.0+)?-05:00$/u)],
            ["2026-12-07", 22],
          ],
          [
            [expect.stringMatching(/^2026-12-08T09:00:00(?:\.0+)?\+05:30$/u)],
            ["2026-12-08", 9],
          ],
          utc,
        ]);
      }),
    );

    it.effect("starts weeks on the project's day, unless SQL names one", () =>
      Effect.gen(function* test() {
        yield* write([sent("tuesday", "03:30:00")]).pipe(
          Effect.provide(sinkLayer),
        );
        const read = sqlReader();
        const weeks = zoned(
          "toStartOfWeek(timestamp), toStartOfWeek(timestamp, 0), toStartOfWeek(timestamp, 3), toMonday(timestamp), dateTrunc('week', timestamp)",
        );
        for (const [day, start] of [
          [0, "2026-12-06"],
          [1, "2026-12-07"],
          [0, "2026-12-06"],
        ] as const) {
          yield* setWeekStart(day);
          expect(yield* read(weeks), String(day)).toEqual([
            [start, "2026-12-06", "2026-12-07", "2026-12-07", "2026-12-07"],
          ]);
        }
      }),
    );

    it.effect("takes back the times it returns", () =>
      Effect.gen(function* test() {
        yield* write([
          sent("before", "03:30:00.122"),
          sent("same", "03:30:00.123"),
          sent("after", "03:30:00.124"),
        ]).pipe(Effect.provide(sinkLayer));
        const read = sqlReader();
        for (const timezone of ["UTC", "America/New_York", "Asia/Kolkata"]) {
          yield* setTimezone(timezone);
          const [, middle] = yield* read(
            `${zoned("timestamp")} order by timestamp`,
          );
          const last = String(middle?.[0]);
          for (const [operator, user] of [
            [">", "after"],
            ["=", "same"],
          ] as const) {
            expect(
              yield* read(
                `${zoned("distinct_id")} and timestamp ${operator} '${last}'`,
              ),
              `${timezone} ${operator}`,
            ).toEqual([[user]]);
          }
        }
      }),
    );

    it.effect("counts recordings by the project's days", () =>
      Effect.gen(function* test() {
        const start = new Date(Date.now() - 30 * 3_600_000);
        yield* query(
          `insert into session_recordings (project_id, session_id, distinct_id, first_timestamp, last_timestamp, retention_period_days, first_received_at)
            values (1, 'zoned', 'u', '${start.toISOString()}', '${start.toISOString()}', 30, now())`,
        );
        const read = sqlReader();
        for (const timezone of ["Pacific/Niue", "Pacific/Kiritimati", "UTC"]) {
          yield* setTimezone(timezone);
          expect(yield* read(recordingsByDay(7)), timezone).toEqual([
            [start.toLocaleDateString("en-CA", { timeZone: timezone }), 1],
          ]);
        }
      }),
    );
  },
);
