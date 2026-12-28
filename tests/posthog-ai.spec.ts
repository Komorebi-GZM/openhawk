import { captureAiGeneration } from "@posthog/ai";
import { Effect } from "effect";
import { expect, test } from "effect-playwright/test";
import { SecureRandom } from "effect/crypto";
import { PostHog } from "posthog-node";
import { PostHog as PostHog5 } from "posthog-node-5.74.0";

import {
  E2EProject,
  e2eProject,
  lakeRows,
  literal,
  OPENHAWK_URL,
  parsed,
  poll,
  rawRows,
} from "./openhawk.ts";
import { captureWithNode5 } from "./posthog-node-5.ts";

interface Upload {
  readonly path: string;
  readonly encoding: string | null;
  readonly status: number;
}

const recorded = (answerOnce?: Response) => {
  const uploads: Upload[] = [];
  const errors: unknown[] = [];
  let given = answerOnce;
  const sending = {
    host: OPENHAWK_URL,
    flushAt: 100,
    flushInterval: 0,
    fetchRetryDelay: 10,
    fetch: async (url: string, options: RequestInit) => {
      const stored = await fetch(url, options);
      const response = given ?? stored;
      given = undefined;
      uploads.push({
        path: new URL(url).pathname,
        encoding: new Headers(options.headers).get("content-encoding"),
        status: response.status,
      });
      return response;
    },
  };
  const listen = (error: unknown) => {
    errors.push(error);
  };
  return { sending, uploads, errors, listen };
};

const sdk = (token: string, answerOnce?: Response) => {
  const { sending, listen, ...seen } = recorded(answerOnce);
  const posthog = new PostHog(token, sending);
  posthog.on("error", listen);
  return { posthog, ...seen };
};

const sdk5 = (token: string, answerOnce?: Response) => {
  const { sending, listen, ...seen } = recorded(answerOnce);
  const posthog = new PostHog5(token, {
    ...sending,
    enableFullAiCapture: true,
  });
  posthog.on("error", listen);
  return { posthog, ...seen };
};

const generation = (distinctId: string, input = "Hello") => ({
  distinctId,
  provider: "openai",
  model: "gpt-4o",
  input: [{ role: "user", content: input }],
  output: [{ role: "assistant", content: "Hi" }],
  usage: { inputTokens: 1000, outputTokens: 100 },
});

const uuid = SecureRandom.SecureRandom.use((random) => random.uuidV4());

const eventsOf = (distinctId: string) =>
  lakeRows(
    `select event, properties from events where distinct_id = ${literal(distinctId)}`,
  );

const storedOnce = (distinctId: string) =>
  Effect.gen(function* () {
    yield* poll(eventsOf(distinctId), (rows) => {
      expect(rows.map((row) => row["event"])).toEqual(["$ai_generation"]);
    });
    const [row] = yield* eventsOf(distinctId);
    expect(parsed(String(row?.["properties"]))).toMatchObject({
      $ai_model: "gpt-4o",
      $ai_input_tokens: 1000,
      $ai_input_cost_usd: 0.0025,
      $ai_output_cost_usd: 0.001,
      $ai_total_cost_usd: 0.0035,
    });
  });

const UPLOAD = { path: "/i/v1/ai/events", encoding: "gzip", status: 200 };

test.describe(() => {
  test.layer(e2eProject("e2e"))((it) => {
    it.describe("@posthog/ai with posthog-node 6", () => {
      it.effect("stores a compressed AI event with its cost", () =>
        Effect.gen(function* () {
          const { token } = yield* E2EProject;
          const distinctId = `ai-${yield* uuid}`;
          const { posthog, uploads, errors } = sdk(token);
          yield* Effect.promise(() =>
            captureAiGeneration(posthog, generation(distinctId)),
          );
          yield* Effect.promise(() => posthog.shutdown());
          expect(errors).toEqual([]);
          expect(uploads).toEqual([UPLOAD]);
          yield* storedOnce(distinctId);
        }),
      );

      it.effect("counts an AI event once that the SDK sent again", () =>
        Effect.gen(function* () {
          const project = yield* E2EProject;
          const distinctId = `ai-again-${yield* uuid}`;
          const { posthog, uploads, errors } = sdk(
            project.token,
            new Response("busy", { status: 503 }),
          );
          yield* Effect.promise(() =>
            captureAiGeneration(posthog, generation(distinctId)),
          );
          yield* Effect.promise(() => posthog.shutdown());
          expect(errors).toEqual([]);
          expect(uploads).toEqual([{ ...UPLOAD, status: 503 }, UPLOAD]);
          yield* poll(rawRows(project.id), (rows) => {
            expect(
              rows.filter((row) => row.distinct_id === distinctId),
            ).toHaveLength(2);
          });
          yield* storedOnce(distinctId);
        }),
      );

      it.effect("tells the app about an AI event that is too large", () =>
        Effect.gen(function* () {
          const { token } = yield* E2EProject;
          const large = `ai-large-${yield* uuid}`;
          const small = `ai-small-${yield* uuid}`;
          const { posthog, uploads, errors } = sdk(token);
          const input = "word ".repeat(200_000);
          posthog.captureAi({
            distinctId: large,
            event: "$ai_generation",
            properties: { $ai_model: "gpt-4o", $ai_input: input },
          });
          yield* Effect.promise(() =>
            captureAiGeneration(posthog, generation(small)),
          );
          yield* Effect.promise(() => posthog.shutdown());
          expect(uploads).toEqual([UPLOAD]);
          expect(errors).toMatchObject([
            { drops: [{ details: "event_too_big" }] },
          ]);
          yield* storedOnce(small);
          expect(yield* eventsOf(large)).toEqual([]);
        }),
      );

      it.effect("stores nothing for a token of no project", () =>
        Effect.gen(function* () {
          const project = yield* E2EProject;
          const lost = `ai-lost-${yield* uuid}`;
          const kept = `ai-kept-${yield* uuid}`;
          const wrong = sdk(`phc_${lost}`);
          yield* Effect.promise(() =>
            captureAiGeneration(wrong.posthog, generation(lost)),
          );
          yield* Effect.promise(() => wrong.posthog.shutdown());
          expect(wrong.uploads).toEqual([UPLOAD]);
          const right = sdk(project.token);
          yield* Effect.promise(() =>
            captureAiGeneration(right.posthog, generation(kept)),
          );
          yield* Effect.promise(() => right.posthog.shutdown());
          yield* storedOnce(kept);
          expect(yield* eventsOf(lost)).toEqual([]);
        }),
      );
    });

    it.describe("posthog-node 5", () => {
      const UPLOAD_5 = { ...UPLOAD, path: "/i/v0/ai/batch/" };

      it.effect("stores what @posthog/ai sends with full AI capture", () =>
        Effect.gen(function* () {
          const { token } = yield* E2EProject;
          const distinctId = `ai5-${yield* uuid}`;
          const { posthog, uploads, errors } = sdk5(token);
          yield* Effect.promise(() =>
            captureWithNode5(posthog, generation(distinctId)),
          );
          yield* Effect.promise(() => posthog.shutdown());
          expect(errors).toEqual([]);
          expect(uploads).toEqual([UPLOAD_5]);
          yield* storedOnce(distinctId);
        }),
      );

      it.effect("counts captureAi() once that was sent again", () =>
        Effect.gen(function* () {
          const project = yield* E2EProject;
          const distinctId = `ai5-again-${yield* uuid}`;
          const { posthog, uploads, errors } = sdk5(
            project.token,
            new Response("busy", { status: 503 }),
          );
          posthog.captureAi({
            distinctId,
            event: "$ai_generation",
            properties: {
              $ai_provider: "openai",
              $ai_model: "gpt-4o",
              $ai_input_tokens: 1000,
              $ai_output_tokens: 100,
            },
          });
          yield* Effect.promise(() => posthog.shutdown());
          expect(errors).toEqual([]);
          expect(uploads).toEqual([{ ...UPLOAD_5, status: 503 }, UPLOAD_5]);
          yield* poll(rawRows(project.id), (rows) => {
            expect(
              rows.filter((row) => row.distinct_id === distinctId),
            ).toHaveLength(2);
          });
          yield* storedOnce(distinctId);
        }),
      );

      it.effect("tells the app about an AI event that is too large", () =>
        Effect.gen(function* () {
          const { token } = yield* E2EProject;
          const large = `ai5-large-${yield* uuid}`;
          const small = `ai5-small-${yield* uuid}`;
          const { posthog, uploads, errors } = sdk5(token);
          posthog.captureAi({
            distinctId: large,
            event: "$ai_generation",
            properties: {
              $ai_model: "gpt-4o",
              $ai_input: "word ".repeat(200_000),
            },
          });
          yield* Effect.promise(() =>
            captureWithNode5(posthog, generation(small)),
          );
          yield* Effect.promise(() => posthog.shutdown());
          expect(uploads.map(({ status }) => status)).toEqual([413, 413, 200]);
          expect(errors.map(String)).toEqual([
            expect.stringContaining("rejected with 413"),
          ]);
          yield* storedOnce(small);
          expect(yield* eventsOf(large)).toEqual([]);
        }),
      );
    });

    it.effect("answers 404 to the AI paths that aren't served", () =>
      Effect.gen(function* () {
        const statuses = yield* Effect.forEach(
          ["/i/v0/ai", "/i/v0/ai/otel", "/i/v0/other"],
          (path) =>
            Effect.promise(async () => {
              const { status } = await fetch(`${OPENHAWK_URL}${path}`, {
                method: "POST",
                body: "{}",
              });
              return status;
            }),
        );
        expect(statuses).toEqual([404, 404, 404]);
      }),
    );
  });
});
