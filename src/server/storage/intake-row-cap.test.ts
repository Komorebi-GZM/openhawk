import { expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import { testApp } from "../testing/app.ts";
import {
  batchText,
  date,
  eventText,
  kafkaRefusal,
  post,
  sentBytes,
  setup,
  token,
  utf8,
  uuid,
  v1,
  v1Batch,
  v1Event,
} from "../testing/intake-fixture.ts";
import {
  MAX_STREAM_ROW_BYTES,
  PIPELINES_MESSAGE_BYTES,
} from "./stream-record.ts";
import type { StreamRecord } from "./stream-record.ts";

const fit = (
  fill: (room: number) => string,
  sink: ReturnType<typeof setup>["sink"],
  pages: StreamRecord[][],
) =>
  Effect.gen(function* () {
    expect(
      (yield* post("/batch/", batchText(eventText(1, '"pad":""')), sink))
        .status,
    ).toBe(200);
    const empty = pages.pop()?.[0];
    return fill(MAX_STREAM_ROW_BYTES - utf8(JSON.stringify(empty)));
  });

const item = (index: number, pad: string) => ({
  token,
  uuid: uuid(index),
  event: "e",
  distinctId: "u",
  timestamp: date,
  receivedAt: date,
  properties: { pad },
});

layer(testApp)("per-event row cap", (it) => {
  it("sits under the Pipelines 1 MB message limit", () => {
    expect(PIPELINES_MESSAGE_BYTES).toBe(1_000_000);
    expect(MAX_STREAM_ROW_BYTES).toBe(983_616);
  });

  for (const [name, fill] of [
    ["ASCII", (room: number) => "b".repeat(room)],
    [
      "emoji",
      (room: number) =>
        "😀".repeat(Math.floor(room / 4)) + "b".repeat(room % 4),
    ],
    [
      "CJK",
      (room: number) =>
        "界".repeat(Math.floor(room / 3)) + "b".repeat(room % 3),
    ],
  ] as const) {
    it.effect(
      `accepts a ${name} row of exactly the cap and refuses one byte more`,
      () =>
        Effect.gen(function* () {
          const { sink, pages } = setup();
          const pad = yield* fit(fill, sink, pages);
          expect(pad.length).toBeLessThanOrEqual(utf8(pad));
          const exact = yield* post(
            "/batch/",
            batchText(eventText(1, `"pad":"${pad}"`)),
            sink,
          );
          expect(exact.status).toBe(200);
          expect(pages).toHaveLength(1);
          expect(sentBytes(pages[0])).toBe(MAX_STREAM_ROW_BYTES + 2);
          expect(pages[0]?.[0]?.properties).toContain(pad);
          pages.length = 0;
          const over = yield* post(
            "/batch/",
            batchText(eventText(1, `"pad":"${pad}b"`)),
            sink,
          );
          expect({
            status: over.status,
            type: over.headers["content-type"],
            text: over.text,
          }).toEqual(kafkaRefusal);
          expect(pages).toEqual([]);
        }),
    );
  }

  it.effect(
    "packs rows into one send up to exactly the cap plus brackets",
    () =>
      Effect.gen(function* () {
        const { sink, pages } = setup();
        yield* sink.write([item(1, ""), item(2, "")]);
        const [first, second] = pages.pop() ?? [];
        const room =
          MAX_STREAM_ROW_BYTES -
          utf8(JSON.stringify(first)) -
          1 -
          utf8(JSON.stringify(second));
        yield* sink.write([item(1, ""), item(2, "p".repeat(room))]);
        expect(pages.map((page) => page.length)).toEqual([2]);
        expect(sentBytes(pages[0])).toBe(MAX_STREAM_ROW_BYTES + 2);
        pages.length = 0;
        yield* sink.write([item(1, ""), item(2, "p".repeat(room + 1))]);
        expect(pages.map((page) => page.length)).toEqual([1, 1]);
      }),
  );

  it.effect(
    "counts the escaping of quotes and control characters in properties",
    () =>
      Effect.gen(function* () {
        const { sink, pages } = setup();
        const quotes = String.raw`\"`.repeat(250_000);
        const controls = String.raw`\u0001`.repeat(70_000);
        const body = batchText(
          eventText(1, `"q":"${quotes}","c":"${controls}"`),
        );
        expect(utf8(body)).toBeLessThan(MAX_STREAM_ROW_BYTES);
        const reply = yield* post("/batch/", body, sink);
        expect({
          status: reply.status,
          type: reply.headers["content-type"],
          text: reply.text,
        }).toEqual(kafkaRefusal);
        expect(pages).toEqual([]);
      }),
  );

  it.effect(
    "refuses a lone event over the cap before any lookup, with the same text",
    () =>
      Effect.gen(function* () {
        const { sink, pages, statements } = setup();
        const big = eventText(2, `"pad":"${"j".repeat(MAX_STREAM_ROW_BYTES)}"`);
        const reply = yield* post("/batch/", batchText(big), sink);
        expect({
          status: reply.status,
          type: reply.headers["content-type"],
          text: reply.text,
        }).toEqual(kafkaRefusal);
        expect(statements).toEqual([]);
        expect(pages).toEqual([]);
      }),
  );

  it.effect(
    "answers 413 for one oversized event but stores the rest of the batch",
    () =>
      Effect.gen(function* () {
        const { sink, pages } = setup();
        const reply = yield* post(
          "/batch/",
          batchText(
            eventText(1, '"ok":1'),
            eventText(2, `"pad":"${"😀".repeat(250_000)}"`),
            eventText(3, '"ok":3'),
          ),
          sink,
        );
        expect(reply.status).toBe(413);
        expect(reply.text).toBe(kafkaRefusal.text);
        expect(pages.flat().map((row) => row.event)).toEqual(["e1", "e3"]);
      }),
  );

  it.effect(
    "keeps a recording beside an oversized row, and still answers 413",
    () =>
      Effect.gen(function* () {
        const { sink, pages, bucket } = setup();
        const oversized = {
          token,
          uuid: uuid(1),
          event: "e",
          distinctId: "u",
          timestamp: date,
          receivedAt: date,
          properties: { pad: "😀".repeat(250_000) },
        };
        const snapshot = {
          ...oversized,
          uuid: uuid(2),
          event: "$snapshot",
          properties: {
            $session_id: "s1",
            $snapshot_data: [{ timestamp: Date.parse(date), type: 3 }],
          },
        };
        const failure = yield* Effect.flip(
          sink.write([snapshot, oversized], { replay: true }),
        );
        expect(failure.cause).toMatchObject({ status: 413 });
        expect(pages.flat().map((row) => row.kind)).toEqual(["recording"]);
        expect([...bucket.objects.keys()]).toHaveLength(1);
      }),
  );

  it.effect("drops only the oversized row on capture v1, and says so", () =>
    Effect.gen(function* () {
      const { sink, pages } = setup();
      const reply = yield* v1(
        v1Batch(
          v1Event(1, '"ok":1'),
          v1Event(2, `"pad":"${"😀".repeat(250_000)}"`),
        ),
        sink,
      );
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({
        results: {
          [uuid(1)]: { result: "ok" },
          [uuid(2)]: { result: "drop", details: "event_too_big" },
        },
      });
      expect(pages.flat().map((row) => row.uuid)).toEqual([uuid(1)]);
    }),
  );
});
