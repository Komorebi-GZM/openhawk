import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { runOnStandIn, STAND_IN_PROJECT } from "./query-stand-in.ts";

beforeAll(() => loadParser());

interface Sent {
  readonly event: string;
  readonly person: string;
  readonly at: number;
  readonly properties?: string;
}

const records = (sent: readonly Sent[]): StreamRecord[] =>
  sent.map((item, index) => ({
    project_id: STAND_IN_PROJECT,
    uuid: `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`,
    event: item.event,
    distinct_id: item.person,
    properties: item.properties ?? "{}",
    timestamp: new Date(item.at).toISOString(),
    received_at: new Date(item.at).toISOString(),
    kind: "event",
    session_id: null,
    request_index: 0,
  }));

const rowsOf = (query: string, sent: readonly Sent[], timezone = "UTC") =>
  Effect.map(
    runOnStandIn(query, records(sent), { env: { timezone } }),
    ({ rows }) => rows,
  );

const countOf = <Item extends Sent>(
  sent: readonly Item[],
  keep: (item: Item) => boolean,
) => sent.filter((item) => keep(item)).length;

const pairsOf = (
  sent: readonly Sent[],
  keep: (left: Sent, right: Sent) => boolean,
) => sent.flatMap((left) => sent.filter((right) => keep(left, right))).length;

const stamped = (at: string, stamp: string) => ({
  event: "$pageview",
  person: "lou",
  at: Date.parse(at),
  properties: JSON.stringify({ timestamp: stamp }),
  stamp,
});

const view = (person: string, at: string): Sent => ({
  event: "$pageview",
  person,
  at: Date.parse(at),
});

describe("the time range that bounds a query keeps every row its filters match", () => {
  it.effect("a date east of UTC starts at that zone's midnight", () =>
    Effect.gen(function* test() {
      const sent = [
        view("ivy", "2026-12-14T14:30:00Z"),
        view("ivy", "2026-12-14T23:30:00Z"),
        view("ivy", "2026-12-15T06:00:00Z"),
      ];
      const rows = yield* rowsOf(
        "SELECT count() FROM events WHERE timestamp >= '2026-12-15'",
        sent,
        "Asia/Tokyo",
      );
      const from = Date.parse("2026-12-15T00:00:00+09:00");
      expect(rows).toEqual([[countOf(sent, (item) => item.at >= from)]]);
    }),
  );

  it.effect("a time west of UTC ends at that zone's clock time", () =>
    Effect.gen(function* test() {
      const sent = [
        view("max", "2026-12-15T20:00:00Z"),
        view("max", "2026-12-16T05:00:00Z"),
        view("max", "2026-12-16T09:00:00Z"),
      ];
      const rows = yield* rowsOf(
        "SELECT count() FROM events WHERE timestamp <= '2026-12-15 23:59:59'",
        sent,
        "America/Los_Angeles",
      );
      const to = Date.parse("2026-12-15T23:59:59-08:00");
      expect(rows).toEqual([[countOf(sent, (item) => item.at <= to)]]);
    }),
  );

  it.effect(
    "each side of a self-join east of UTC keeps its own zone's dates",
    () =>
      Effect.gen(function* test() {
        const sent = [
          view("kai", "2026-12-14T23:30:00Z"),
          view("kai", "2026-11-30T20:00:00Z"),
          view("kai", "2026-11-30T10:00:00Z"),
        ];
        const rows = yield* rowsOf(
          `SELECT count() FROM events a JOIN events b ON a.distinct_id = b.distinct_id
         WHERE a.timestamp >= '2026-12-15' AND b.timestamp >= '2026-12-01'`,
          sent,
          "Asia/Tokyo",
        );
        const recent = Date.parse("2026-12-15T00:00:00+09:00");
        const month = Date.parse("2026-12-01T00:00:00+09:00");
        expect(rows).toEqual([
          [
            pairsOf(
              sent,
              (left, right) =>
                left.person === right.person &&
                left.at >= recent &&
                right.at >= month,
            ),
          ],
        ]);
      }),
  );

  it.effect("a property named timestamp does not bound the event time", () =>
    Effect.gen(function* test() {
      const sent = [
        stamped("2026-12-02T09:00:00Z", "2026-12-15"),
        stamped("2026-12-14T09:00:00Z", "2026-12-15"),
        stamped("2026-12-02T10:00:00Z", "2026-12-05"),
      ];
      const rows = yield* rowsOf(
        `SELECT count() FROM events properties
         WHERE properties.timestamp >= '2026-12-10' AND timestamp >= '2026-12-01'`,
        sent,
      );
      const from = Date.parse("2026-12-01T00:00:00Z");
      expect(rows).toEqual([
        [
          countOf(
            sent,
            (item) => item.stamp >= "2026-12-10" && item.at >= from,
          ),
        ],
      ]);
    }),
  );

  it.effect(
    "a filter on an alias in other letter case bounds only that alias",
    () =>
      Effect.gen(function* test() {
        const sent = [
          view("fay", "2026-12-02T09:00:00Z"),
          view("fay", "2026-12-14T09:00:00Z"),
        ];
        const rows = yield* rowsOf(
          `SELECT count() FROM events a JOIN events A ON a.distinct_id = A.distinct_id
         WHERE a.timestamp >= '2026-12-10'`,
          sent,
        );
        const from = Date.parse("2026-12-10T00:00:00Z");
        expect(rows).toEqual([
          [
            pairsOf(
              sent,
              (left, right) => left.person === right.person && left.at >= from,
            ),
          ],
        ]);
      }),
  );
});
