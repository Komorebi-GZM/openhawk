import { expect, layer } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { testApp } from "../testing/app.ts";
import {
  date,
  eventText,
  post,
  sentBytes,
  setup,
  token,
  v1,
  v1Batch,
  v1Event,
} from "../testing/intake-fixture.ts";
import { MAX_STREAM_ROW_BYTES } from "./stream-record.ts";
import type { StreamRecord } from "./stream-record.ts";

const batch = (event: string, sentAt?: string) =>
  `{"api_key":"${token}",${sentAt === undefined ? "" : `"sent_at":"${sentAt}",`}"batch":[${event}]}`;

const propertiesOf = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const sentAtOf = (row: StreamRecord | undefined) =>
  propertiesOf(row?.properties)["$sent_at"];

const store = (body: string, query = "") =>
  Effect.gen(function* () {
    const { sink, pages } = setup();
    const { status } = yield* post(`/batch/${query}`, body, sink);
    expect(status).toBe(200);
    return pages[0]?.[0];
  });

layer(testApp)("the time an SDK sent its request", (it) => {
  it.effect.each([
    {
      name: "the batch's sent_at",
      sentAt: "2020-02-23T02:15:00.000Z",
      stored: "2020-02-23T02:15:00.000Z",
    },
    {
      name: "the batch's sent_at in UTC when it has another offset",
      sentAt: "2020-02-23T04:15:00.250+02:00",
      stored: "2020-02-23T02:15:00.250Z",
    },
    {
      name: "the _ query parameter",
      query: "?_=1704067200000",
      stored: "2024-01-01T00:00:00.000Z",
    },
    {
      name: "the batch's sent_at over the _ query parameter",
      sentAt: "2020-02-23T02:15:00.000Z",
      query: "?_=1704067200000",
      stored: "2020-02-23T02:15:00.000Z",
    },
    {
      name: "the _ query parameter when the batch's sent_at is malformed",
      sentAt: "soon",
      query: "?_=1704067200000",
      stored: "2024-01-01T00:00:00.000Z",
    },
    { name: "nothing when no time was sent", stored: undefined },
    {
      name: "nothing when the only sent_at is malformed",
      sentAt: "soon",
      stored: undefined,
    },
    {
      name: "nothing when _ is in seconds",
      query: "?_=1704067200",
      stored: undefined,
    },
  ])("is stored as $sent_at: $name", ({ sentAt, query, stored }) =>
    Effect.gen(function* () {
      const row = yield* store(
        batch(eventText(1, '"plan":"pro"'), sentAt),
        query,
      );
      expect(sentAtOf(row)).toBe(stored);
      expect(propertiesOf(row?.properties)).toMatchObject({ plan: "pro" });
    }),
  );

  it.effect("replaces an event's own $sent_at only when it is known", () =>
    Effect.gen(function* () {
      const own = eventText(1, '"$sent_at":"mine"');
      expect(
        sentAtOf(yield* store(batch(own, "2020-02-23T02:15:00.000Z"))),
      ).toBe("2020-02-23T02:15:00.000Z");
      expect(sentAtOf(yield* store(batch(own)))).toBe("mine");
    }),
  );

  it.effect("is kept when the SDK asks for no clock correction", () =>
    Effect.gen(function* () {
      const row = yield* store(
        batch(
          eventText(1, '"$ignore_sent_at":true'),
          "2020-02-23T02:15:00.000Z",
        ),
      );
      expect(sentAtOf(row)).toBe("2020-02-23T02:15:00.000Z");
    }),
  );

  it.effect("is kept on an error", () =>
    Effect.gen(function* () {
      const error = eventText(
        1,
        '"$exception_list":[{"type":"Error","value":"broke"}]',
      ).replace('"event":"e1"', '"event":"$exception"');
      const row = yield* store(batch(error, "2020-02-23T02:15:00.000Z"));
      expect(row?.fingerprint).toBeTruthy();
      expect(sentAtOf(row)).toBe("2020-02-23T02:15:00.000Z");
    }),
  );

  it.effect("is kept on an error whose message is cut", () =>
    Effect.gen(function* () {
      const error = eventText(
        1,
        `"$exception_list":[{"type":"Error","value":"${"a".repeat(500_000)}"}]`,
      ).replace('"event":"e1"', '"event":"$exception"');
      const row = yield* store(batch(error, "2020-02-23T02:15:00.000Z"));
      expect(propertiesOf(row?.properties)).toMatchObject({
        $exception_values: [`${"a".repeat(9997)}...`],
        $sent_at: "2020-02-23T02:15:00.000Z",
      });
    }),
  );

  it.effect("comes from the request header on /i/v1", () =>
    Effect.gen(function* () {
      const { sink, pages } = setup();
      const body = v1Batch(v1Event(1, '"plan":"pro"')).replaceAll(
        date,
        "2020-02-23T02:15:00.000Z",
      );
      const { status } = yield* v1(body, sink);
      expect(status).toBe(200);
      expect(sentAtOf(pages[0]?.[0])).toBe(date);
    }),
  );

  it.effect("isn't added to a recording", () =>
    Effect.gen(function* () {
      const { sink, pages } = setup();
      const { status } = yield* post(
        "/s/?_=1704067200000",
        JSON.stringify([
          {
            event: "$snapshot",
            properties: {
              token,
              distinct_id: "u",
              $session_id: "0190a6f1-0000-7000-8000-000000000001",
              $snapshot_data: [{ type: 3, timestamp: 1_704_067_200_000 }],
            },
          },
        ]),
        sink,
      );
      expect(status).toBe(200);
      expect(pages[0]?.[0]?.kind).toBe("recording");
      expect(pages[0]?.[0]?.properties).not.toContain("sent_at");
    }),
  );

  it.effect("is left out of an event that fits only without it", () =>
    Effect.gen(function* () {
      const { sink, pages } = setup();
      const send = (length: number, sentAt?: string) =>
        post(
          "/batch/",
          batch(eventText(1, `"pad":"${"p".repeat(length)}"`), sentAt),
          sink,
        );
      let fits = MAX_STREAM_ROW_BYTES - 2000;
      let tooLong = MAX_STREAM_ROW_BYTES;
      while (tooLong - fits > 1) {
        const middle = Math.floor((fits + tooLong) / 2);
        if ((yield* send(middle)).status === 200) {
          fits = middle;
        } else {
          tooLong = middle;
        }
      }
      pages.length = 0;
      expect((yield* send(fits, date)).status).toBe(200);
      expect(sentAtOf(pages[0]?.[0])).toBeUndefined();
      expect(sentBytes(pages[0])).toBe(MAX_STREAM_ROW_BYTES + 2);
      pages.length = 0;
      expect((yield* send(fits - 100, date)).status).toBe(200);
      expect(sentAtOf(pages[0]?.[0])).toBe(date);
      expect((yield* send(tooLong, date)).status).toBe(413);
    }),
  );
});
