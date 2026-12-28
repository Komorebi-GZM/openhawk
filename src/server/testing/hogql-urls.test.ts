import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { compiled, rejection } from "../hawkql/compile/testing.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { runOnStandIn, STAND_IN_PROJECT } from "./query-stand-in.ts";

beforeAll(() => loadParser());

// Printed by `SELECT domain(url), path(url)` on ClickHouse 26.9.59.12.
const PARTS = [
  ["", "", ""],
  ["https://www.Example.com:8443/a/b?x=1#y", "www.Example.com", "/a/b"],
  ["https://a.com", "a.com", ""],
  ["https://a.com/", "a.com", "/"],
  ["https://a.com?x=/foo", "a.com", "/foo"],
  ["https://a.com//double", "a.com", "//double"],
  ["https://a.com/%F0%9F/é?q", "a.com", "/%F0%9F/é"],
  ["//cdn.a.com/x", "cdn.a.com", "/x"],
  ["a.com/path", "a.com", "/path"],
  ["com.app.screen", "com.app.screen", ""],
  ["http://1.2.3.4:80/x", "1.2.3.4", "/x"],
  ["http://user@a.com/x", "a.com", "/x"],
  ["http://a.b@localhost/x", "localhost", "/x"],
  ["http://localhost/x", "", "/x"],
  ["localhost:3000/x", "", "/x"],
  ["a.b://localhost/x", "", "/x"],
  ["http://[::1]/x", "", "/x"],
  ["file:///Users/x/y", "", "/Users/x/y"],
  ["/just/path", "", "/just/path"],
  ["about:blank", "", ""],
] as const;

describe("domain() and path()", () => {
  it.effect.each(PARTS)("read %s as ClickHouse does", ([url, host, path]) =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        `select domain('${url}'), path('${url}'), domain(null), path(null)`,
        [],
      );
      expect(rows).toEqual([[host, path, null, null]]);
    }),
  );

  it.each(["domain", "path"])("%s takes text only", (name) => {
    expect(rejection(`select ${name}(timestamp) from events`)).toBe(
      "type_mismatch",
    );
  });
});

const S1 = "0193f6d2-7c1e-7abc-8000-0000000000a1";
const S2 = "0193f6d2-7c1e-7abc-8000-0000000000a2";

const sent = (
  second: number,
  session_id: string | null,
  properties: Record<string, unknown>,
): StreamRecord => {
  const at = `2026-12-15T10:00:0${second}.000000Z`;
  return {
    project_id: STAND_IN_PROJECT,
    uuid: `0193f6d2-7c1e-7000-8000-00000000000${second}`,
    event: "$pageview",
    distinct_id: "d1",
    properties: JSON.stringify(properties),
    timestamp: at,
    received_at: at,
    kind: "event",
    session_id,
    request_index: 0,
  };
};

describe("the URL columns of sessions", () => {
  it.effect("reads page paths and hosts from the entry and end URLs", () =>
    Effect.gen(function* test() {
      const fields =
        "$entry_pathname, $entry_hostname, $end_pathname, $end_hostname, $exit_pathname";
      const { rows } = yield* runOnStandIn(
        `select ${fields} from sessions order by session_id`,
        [
          sent(1, S1, {
            $current_url: "https://shop.test:8443/cart?step=1#top",
          }),
          sent(2, S1, {
            $current_url: "http://localhost:3000/done",
          }),
          sent(3, S2, {}),
        ],
      );
      expect(rows).toEqual([
        ["/cart", "shop.test", "/done", "", "/done"],
        [null, null, null, null, null],
      ]);
      expect(
        (yield* runOnStandIn(
          "select session.$entry_hostname, session.$entry_pathname from events",
          [sent(4, null, {})],
        )).rows,
      ).toEqual([[null, null]]);
    }),
  );

  it("orders the URL columns of SELECT * as PostHog does", () => {
    expect(
      compiled("select * from sessions")
        .columns.map(({ label }) => label)
        .slice(3, 12),
    ).toEqual([
      "$end_timestamp",
      "$entry_current_url",
      "$entry_pathname",
      "$entry_hostname",
      "$end_current_url",
      "$end_pathname",
      "$end_hostname",
      "$entry_referring_domain",
      "$last_external_click_url",
    ]);
  });
});
