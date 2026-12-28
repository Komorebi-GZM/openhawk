import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { storedStringLiteral } from "../hawkql/literal.ts";
import { ApiError } from "./errors.ts";
import { literalTextProblem } from "./events-params.ts";
import { listQuery } from "./recording-list-query.ts";

const withEvent = (id: string) =>
  listQuery(
    new URL(
      `http://openhawk.localhost/?events=${encodeURIComponent(JSON.stringify([{ type: "events", id }]))}`,
    ),
  );

describe("request text bound for lake literals", () => {
  it.each([
    ["a NUL", "a\u0000b"],
    ["a lone high surrogate", "a\uD800"],
    ["a lone low surrogate", "\uDC01b"],
  ])("refuses %s as a 400 naming the field", (_name, value) => {
    const refused = literalTextProblem("event", [null, "ok", value]);
    expect(refused).toBeInstanceOf(ApiError);
    expect(refused).toMatchObject({
      status: 400,
      code: "invalid_input",
      attr: "event",
    });
    expect(() => storedStringLiteral(value)).toThrow();
  });

  it.each([
    ["a backslash", String.raw`a\b`],
    ["a quote", "it's"],
    ["a C1 control", "a\u0085b"],
    ["a newline", "a\nb"],
    ["unicode", "héllo 🦅"],
  ])("accepts %s, which the stored literal encodes", (_name, value) => {
    expect(literalTextProblem("event", [value, undefined])).toBeUndefined();
    expect(() => storedStringLiteral(value)).not.toThrow();
  });

  it.effect("refuses an unencodable recording event filter as a 400", () =>
    Effect.gen(function* test() {
      const refused = yield* Effect.flip(withEvent("a\u0000b"));
      expect(refused).toMatchObject({
        status: 400,
        code: "invalid_input",
        attr: "events",
      });
    }),
  );

  it.effect("keeps an encodable recording event filter exactly", () =>
    Effect.gen(function* test() {
      const id = "it's\\done\u0085";
      expect(yield* withEvent(id)).toMatchObject({
        events: [{ type: "events", id }],
      });
    }),
  );
});
