import { expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { logged } from "../testing/logs.ts";
import { aiEventProcessor, enrichAiEvent } from "./enrich.ts";

const otel = (properties: Readonly<Record<string, unknown>>) =>
  Effect.flatMap(aiEventProcessor(), (processEvent) =>
    enrichAiEvent(processEvent, "$ai_span", {
      $ai_ingestion_source: "otel",
      ...properties,
    }),
  );

it.effect("makes a root span the trace, and leaves its children spans", () =>
  Effect.gen(function* () {
    expect((yield* otel({})).name).toBe("$ai_trace");
    expect((yield* otel({ $ai_parent_id: "parent" })).name).toBe("$ai_span");
  }),
);

it.effect("moves system instructions into the input", () =>
  Effect.gen(function* () {
    const { properties } = yield* otel({
      "gen_ai.system_instructions": "Be brief",
    });
    expect(properties).toMatchObject({
      $ai_input: [{ role: "system", content: "Be brief" }],
    });
    expect(properties).not.toHaveProperty(["gen_ai.system_instructions"]);
  }),
);

it.effect.each([
  ["system instructions", "gen_ai.system_instructions", "x".repeat(500_001)],
  ["messages", "events", JSON.stringify(["x".repeat(500_001)])],
  ["cut messages", "events", '[{"content":"hel'],
] as const)("keeps %s it can't convert", ([, key, sent]) =>
  Effect.gen(function* () {
    expect((yield* otel({ [key]: sent })).properties[key]).toBe(sent);
  }),
);

it.effect("keeps events as sent and logs it once without the AI part", () =>
  logged((lines) =>
    Effect.gen(function* () {
      const processEvent = yield* aiEventProcessor(() =>
        Promise.reject(new Error("no such module")),
      );
      const sent = { $ai_model: "gpt-4o", $ai_input_tokens: 5 };
      for (const name of ["$ai_generation", "$ai_embedding"]) {
        expect(yield* enrichAiEvent(processEvent, name, sent)).toEqual({
          name,
          properties: sent,
        });
      }
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("ERROR");
      expect(lines[0]).toContain("no such module");
    }),
  ),
);

const USED = {
  $ai_model: "gpt-4o",
  $ai_input_tokens: 1000,
  $ai_output_tokens: 100,
};
const LARGEST = 1.797e308;
const LONG: readonly (readonly [string, number, object])[] = [
  ["price", 1, { $ai_input_token_price: `${"9".repeat(80_000)}x` }],
  ["cost", 1, { $ai_total_cost_usd: `${"9".repeat(80_000)}x` }],
  [
    "list of calls",
    1,
    {
      $ai_output_choices: `function_call ${"ResponseFunctionToolCall(".repeat(19_000)}`,
    },
  ],
  [
    "model",
    6,
    { $ai_model: "g-p.".repeat(220_000), $ai_provider: "amazon-bedrock" },
  ],
  [
    "list of numbered keys",
    1,
    {
      $ai_ingestion_source: "otel",
      "traceloop.span.kind": "llm",
      ...Object.fromEntries(
        Array.from({ length: 100_000 }, (_value, index) => [
          `gen_ai.prompt.0.tool_calls.${index}.id`,
          index,
        ]),
      ),
    },
  ],
  [
    "number",
    2000,
    {
      $ai_input_tokens: LARGEST,
      $ai_output_tokens: LARGEST,
      $ai_input_token_price: LARGEST,
      $ai_output_token_price: LARGEST,
      $ai_request_price: LARGEST,
      $ai_request_count: LARGEST,
    },
  ],
];

it.effect.each(LONG)(
  "reads a long %s in time",
  ([, count, sent]) =>
    Effect.gen(function* () {
      const processEvent = yield* aiEventProcessor();
      yield* Effect.forEach(
        Array.from({ length: count }),
        () =>
          enrichAiEvent(processEvent, "$ai_generation", { ...USED, ...sent }),
        { discard: true },
      );
    }),
  2000,
);

it.effect("searches for at most 200 models that aren't in the list", () =>
  Effect.gen(function* () {
    const processEvent = yield* aiEventProcessor();
    const costOf = (model: string) =>
      Effect.map(
        enrichAiEvent(processEvent, "$ai_generation", {
          ...USED,
          $ai_model: model,
        }),
        ({ properties }) => properties["$ai_total_cost_usd"],
      );
    const own = Array.from({ length: 199 }, (_value, index) => `zz${index}zz`);
    expect(yield* costOf("my-gpt-4o")).toBe(0.0035);
    expect(new Set(yield* Effect.forEach(own, costOf))).toEqual(
      new Set([undefined]),
    );
    expect(yield* costOf("your-gpt-4o")).toBeUndefined();
    expect(yield* costOf("my-gpt-4o")).toBe(0.0035);
    expect(yield* costOf("openai/gpt-4o")).toBe(0.0035);
  }),
);

it.effect.each([
  ["without decimals", "3.", 3],
  ["with an exponent", ".5e1", 5],
  ["with many zeros", `${"0".repeat(5000)}2`, 2],
] as const)("reads the price of a token sent as text %s", ([, price, cost]) =>
  Effect.gen(function* () {
    const { properties } = yield* enrichAiEvent(
      yield* aiEventProcessor(),
      "$ai_generation",
      {
        $ai_model: "own",
        $ai_input_tokens: 1,
        $ai_input_token_price: price,
        $ai_output_token_price: 0,
      },
    );
    expect(properties["$ai_total_cost_usd"]).toBe(cost);
  }),
);

it.effect("keeps a token count that has no text form", () =>
  Effect.gen(function* () {
    const tokens = { toString: 1, valueOf: 1 };
    const { properties } = yield* enrichAiEvent(
      yield* aiEventProcessor(),
      "$ai_generation",
      { ...USED, $ai_input_tokens: tokens },
    );
    expect(properties["$ai_input_tokens"]).toEqual(tokens);
  }),
);
