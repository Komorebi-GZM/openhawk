import { expect, layer } from "@effect/vitest";
import { Effect, Result } from "effect";

import { testApp } from "../testing/app.ts";
import {
  batchText,
  eventText,
  post,
  setup,
  v1,
  v1Batch,
  v1Event,
} from "../testing/intake-fixture.ts";
import { checkStreamNumbers, STREAM_FIELDS } from "./stream-record.ts";

layer(testApp)("numeric stream columns", (it) => {
  const MAX = String(Number.MAX_SAFE_INTEGER);
  const TWO_53 = String(2n ** 53n);
  const TWO_53_PLUS_1 = String(2n ** 53n + 1n);
  const INT64_MAX = String(2n ** 63n - 1n);
  it.effect.each([
    MAX,
    TWO_53,
    TWO_53_PLUS_1,
    `-${MAX}`,
    `-${TWO_53}`,
    `-${TWO_53_PLUS_1}`,
    INT64_MAX,
    "1e300",
    "1.5",
    `"${MAX}"`,
    `"${TWO_53}"`,
  ] as const)("keeps %s in the event's properties", (literal) =>
    Effect.gen(function* () {
      const { sink, pages } = setup();
      const reply = yield* post(
        "/batch/",
        batchText(eventText(1, `"num":${literal}`)),
        sink,
      );
      expect(reply.status).toBe(200);
      const row = pages[0]?.[0];
      expect(typeof row?.properties).toBe("string");
      const expected: unknown = JSON.parse(literal);
      expect(JSON.parse(row?.properties ?? "{}")).toMatchObject({
        num: expected,
      });
    }),
  );

  it("declares properties a string column and every number column int64", () => {
    expect(STREAM_FIELDS.find((field) => field.name === "properties")).toEqual({
      name: "properties",
      type: "string",
      required: true,
    });
    expect(
      STREAM_FIELDS.filter((field) => field.type === "int64").map(
        (field) => field.name,
      ),
    ).toEqual(["project_id", "request_index"]);
  });

  it.effect("keeps 2^63-1 in properties as text, not as an int64 column", () =>
    Effect.gen(function* () {
      const { sink, pages } = setup();
      yield* post(
        "/batch/",
        batchText(
          eventText(1, '"num":9223372036854775807,"m":9223372036854775807'),
        ),
        sink,
      );
      const row = pages[0]?.[0];
      expect(row?.properties).toContain('"m":9223372036854776000');
      const values = new Map<string, unknown>(Object.entries(row ?? {}));
      for (const field of STREAM_FIELDS) {
        const value = values.get(field.name);
        if (typeof value === "number") {
          expect(Number.isSafeInteger(value) || Math.abs(value) < 2 ** 53).toBe(
            true,
          );
        }
      }
    }),
  );

  it("refuses an int64 value out of range in the writer", () => {
    const row = {
      project_id: 1,
      request_index: Number.MAX_SAFE_INTEGER,
    };
    expect(Result.isSuccess(checkStreamNumbers(row))).toBe(true);
    for (const patch of [
      { project_id: 2 ** 53 },
      { project_id: -(2 ** 53) },
      { request_index: 1.5 },
      { request_index: null },
      { request_index: Number.NaN },
      { request_index: Number.POSITIVE_INFINITY },
      { request_index: "1" },
    ]) {
      const problem = Result.match(checkStreamNumbers({ ...row, ...patch }), {
        onSuccess: () => "accepted",
        onFailure: ({ message }) => message,
      });
      expect(problem).toMatch(/Invalid int64 column/u);
    }
  });

  it.effect.each(["1e400", "-1e400", "1e999"])(
    "refuses %s (Infinity after JSON.parse) for the whole legacy request, naming the event",
    (literal) =>
      Effect.gen(function* () {
        const { sink, pages, statements } = setup();
        const reply = yield* post(
          "/batch/",
          batchText(
            eventText(1, '"ok":1'),
            eventText(2, `"x":{"y":[0,${literal}]}`),
          ),
          sink,
        );
        expect({ status: reply.status, text: reply.text }).toEqual({
          status: 400,
          text: "failed to parse request: number out of range at batch[1].properties.x.y[1]",
        });
        expect(pages).toEqual([]);
        expect(statements).toEqual([]);
      }),
  );

  it.effect("refuses NaN and Infinity literals as invalid JSON", () =>
    Effect.gen(function* () {
      const { sink, pages } = setup();
      for (const literal of ["NaN", "Infinity", "-Infinity"]) {
        const reply = yield* post(
          "/batch/",
          batchText(eventText(1, `"x":${literal}`)),
          sink,
        );
        expect(reply.status).toBe(400);
        expect(reply.text).toMatch(/^failed to parse request: /u);
      }
      expect(pages).toEqual([]);
    }),
  );

  it.effect("keeps 1e308, 1e-400 and long digit strings in strings", () =>
    Effect.gen(function* () {
      const { sink, pages } = setup();
      const reply = yield* post(
        "/batch/",
        batchText(
          eventText(
            1,
            `"big":1e308,"tiny":1e-400,"text":"1e400","digits":"${"9".repeat(400)}"`,
          ),
        ),
        sink,
      );
      expect(reply.status).toBe(200);
      expect(JSON.parse(pages[0]?.[0]?.properties ?? "{}")).toEqual({
        distinct_id: "u",
        big: 1e308,
        tiny: 0,
        text: "1e400",
        digits: "9".repeat(400),
      });
    }),
  );

  it.effect("refuses 1e400 on capture v1 with its request_parsing_error", () =>
    Effect.gen(function* () {
      const { sink, pages } = setup();
      const reply = yield* v1(
        v1Batch(v1Event(1, '"ok":1'), v1Event(2, '"x":1e400')),
        sink,
      );
      expect(reply.status).toBe(400);
      expect(reply.body).toMatchObject({
        error: "request_parsing_error",
        error_description:
          "Failed to parse request body: number out of range at batch[1].properties.x.",
      });
      expect(pages).toEqual([]);
    }),
  );
});

layer(testApp)("the errors of one request", (it) => {
  it.effect("groups every error, but describes only so many", () =>
    Effect.gen(function* () {
      const { sink, pages } = setup();
      const frames = Array.from({ length: 100 }, () => ({
        platform: "python",
        filename: "app.py",
        function: "run",
      }));
      const list = JSON.stringify([
        { type: "Error", value: "x", stacktrace: { type: "raw", frames } },
      ]);
      const errors = Array.from({ length: 150 }, (_value, index) =>
        eventText(index, `"$exception_list":${list}`).replace(
          `"e${index}"`,
          '"$exception"',
        ),
      );
      const reply = yield* post("/batch/", batchText(...errors), sink);
      expect(reply.status).toBe(200);
      const rows = pages.flat();
      expect(rows).toHaveLength(150);
      expect(new Set(rows.map((row) => row.fingerprint)).size).toBe(1);
      const described = rows.map(({ properties }) =>
        properties.includes('"$exception_fingerprint_record"'),
      );
      expect(described.slice(0, 50)).not.toContain(false);
      expect(described.slice(-25)).not.toContain(true);
    }),
  );
});
