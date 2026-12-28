import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { distinctIdKey } from "../../persons/person-key.ts";
import { bookshopQuery } from "../hawkql/testing/bookshop-queries.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { record } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const START = "2026-12-08T00:00:00.000Z";
const END = "2026-12-15T00:00:00.000Z";
const LONG_AGO = "2026-10-01T09:00:00.000Z";

const member = (name: string) => name.padEnd(12, "-");
const records: StreamRecord[] = [];
const add = (
  name: string,
  timestamp: string,
  event: string,
  properties: Readonly<Record<string, unknown>> = {},
) => {
  records.push(
    record(records.length, properties, {
      event,
      distinct_id: member(name),
      timestamp,
      received_at: timestamp,
    }),
  );
};
const joined = (name: string) => {
  add(name, LONG_AGO, "$pageview");
};
const buy = (name: string, timestamp: string, format?: string) => {
  add(name, timestamp, "book bought", format === undefined ? {} : { format });
};

joined("three-days");
buy("three-days", "2026-12-09T10:00:00.000Z", "paper");
buy("three-days", "2026-12-10T10:00:00.000Z", "paper");
buy("three-days", "2026-12-12T10:00:00.000Z", "audio");

buy("new-at-end", "2026-12-14T23:59:59.999Z", "paper");
buy("new-at-start", START, "paper");

joined("buys-at-end");
buy("buys-at-end", END, "paper");

joined("gift-only");
buy("gift-only", "2026-12-10T10:00:00.000Z", "gift card");

joined("no-format");
buy("no-format", "2026-12-10T10:00:00.000Z");

joined("sample-only");
add("sample-only", "2026-12-10T10:00:00.000Z", "sample read");

buy("not-a-member-id", "2026-12-10T10:00:00.000Z", "paper");

joined("merged-a");
buy("merged-a", "2026-12-09T10:00:00.000Z", "paper");
buy("merged-b", "2026-12-11T10:00:00.000Z", "audio");

describe("distinct buyers over a window", () => {
  it.effect("counts each person once, from the start up to the end", () =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        bookshopQuery("buyersInWindow", 7),
        records,
        {
          personKeys: [
            {
              distinctId: member("merged-b"),
              key: distinctIdKey(member("merged-a")),
              retired: [],
            },
          ],
        },
      );
      expect(rows).toEqual([[6, 8, 2, 2, 4]]);
    }),
  );
});
