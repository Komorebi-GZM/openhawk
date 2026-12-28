import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { MOST_PROPERTY_TYPES } from "../../property-types/notes.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { capturedProject } from "../testing/captured-project.ts";
import type { Sent } from "../testing/captured-project.ts";
import { onEachDatabase, portableSql } from "../testing/databases.ts";

const buy = (
  properties: Readonly<Record<string, unknown>>,
  more: Partial<Sent> = {},
) => ({
  event: "buy",
  distinct_id: "ana",
  properties,
  ...more,
});

const received = (rows: readonly StreamRecord[], secondsAgo: number) =>
  rows.map((row) => ({
    ...row,
    received_at: new Date(Date.now() - secondsAgo * 1000).toISOString(),
  }));

const many = (start: string) =>
  Object.fromEntries(
    Array.from({ length: 3000 }, (_unused, index) => [
      `${start}${index}`.padEnd(190, "x"),
      1,
    ]),
  );

const PRICES =
  "select properties.price from events where event = 'buy' order by properties.order";

onEachDatabase("The type of a property in SQL", (it) => {
  it.effect("doesn't come from a repeat of an event", () =>
    Effect.gen(function* () {
      const { send, sql } = yield* capturedProject;
      const sent = {
        uuid: "0193f6d2-7c1e-7000-8000-00000000c0de",
        timestamp: new Date(Date.now() - 60_000).toISOString(),
      };
      yield* send(buy({ order: 1 }, sent));
      yield* send(buy({ order: 1, price: true }, sent));
      yield* send(buy({ order: 2, price: 9 }));
      expect(yield* sql(PRICES)).toEqual([[null], [9]]);
    }),
  );

  it.effect("doesn't come from an event older than the project keeps", () =>
    Effect.gen(function* () {
      const { send, sql } = yield* capturedProject;
      yield* send(
        buy({ price: true }, { timestamp: "2010-01-01T00:00:00.000Z" }),
        buy({ price: 9 }),
      );
      expect(yield* sql(PRICES)).toEqual([[9]]);
    }),
  );

  it.effect("doesn't come from a deleted event", () =>
    Effect.gen(function* () {
      const { capture, foldPage, read, send, sql } = yield* capturedProject;
      yield* send({ event: "signup", distinct_id: "ana" });
      const late = yield* capture(buy({ price: true }));
      yield* read("persons/bulk_delete/", {
        distinct_ids: ["ana"],
        delete_events: true,
      });
      yield* foldPage(late);
      yield* send(buy({ price: 9 }, { distinct_id: "bob" }));
      expect(yield* sql(PRICES)).toEqual([[9]]);
    }),
  );

  for (const pages of [1, 2]) {
    it.effect(
      `comes from the first event in the stream when it's read in ${pages === 1 ? "one page" : "two pages"}`,
      () =>
        Effect.gen(function* () {
          const { capture, foldPage, sql } = yield* capturedProject;
          const first = received(
            yield* capture(buy({ order: 1, price: "free" })),
            10,
          );
          const second = received(
            yield* capture(buy({ order: 2, price: 9 })),
            20,
          );
          if (pages === 1) {
            yield* foldPage([...first, ...second]);
          } else {
            yield* foldPage(first);
            yield* foldPage(second);
          }
          expect(yield* sql(PRICES)).toEqual([["free"], ["9"]]);
        }),
    );
  }

  it.effect("goes to the first new name when there's room for one more", () =>
    Effect.gen(function* () {
      const { send, sql } = yield* capturedProject;
      yield* portableSql(
        `insert into property_types (project_id, name, type, first_received_at)
          with recursive n(i) as (select 1 union all select i + 1 from n
            where i < ${MOST_PROPERTY_TYPES - 1})
          select 1, 'n' || i, 'String', '2026-12-07T12:00:00.000Z' from n`,
      );
      yield* send(
        buy({ zone: 1, ...many("m") }),
        buy(many("l")),
        buy({ amount: 9 }),
      );
      expect(
        yield* sql(
          "select max(properties.zone), max(properties.amount) from events",
        ),
      ).toEqual([[1, "9"]]);
    }),
  );
});
