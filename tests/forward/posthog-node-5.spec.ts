import { gunzipSync } from "node:zlib";

import { Effect, Layer } from "effect";
import { expect, test } from "effect-playwright/test";
import { PostHog } from "posthog-node-5.74.0";

import { E2EProject, OPENHAWK_URL, e2eProject } from "../openhawk.ts";
import { captureWithNode5 } from "../posthog-node-5.ts";
import { FakePostHog, answered, fakePostHog } from "./fake-posthog.ts";
import { onlyRequest, storedOnce, uuid } from "./sdk.ts";

test.describe(() => {
  test.layer(Layer.merge(e2eProject("forward"), fakePostHog))((it) => {
    it.describe("posthog-node 5 with FORWARD_TO set", () => {
      it.effect(
        "sends the AI events of posthog-node 5 to PostHog and stores them",
        () =>
          Effect.gen(function* () {
            const project = yield* E2EProject;
            const fake = yield* FakePostHog;
            yield* fake.answer(
              answered(200, '{"status":1}', "application/json", {}),
            );
            const distinctId = `ai5-${yield* uuid}`;
            const posthog = new PostHog(project.token, {
              host: OPENHAWK_URL,
              enableFullAiCapture: true,
            });
            const errors: unknown[] = [];
            posthog.on("error", (error: unknown) => {
              errors.push(error);
            });
            yield* Effect.promise(() =>
              captureWithNode5(posthog, {
                distinctId,
                provider: "openai",
                model: "gpt-4o",
                input: [{ role: "user", content: "Hello" }],
                output: [{ role: "assistant", content: "Hi" }],
                usage: { inputTokens: 1000, outputTokens: 100 },
              }),
            );
            yield* Effect.promise(() => posthog.shutdown());
            expect(errors).toEqual([]);
            const received = yield* onlyRequest;
            expect(received.url).toBe("/i/v0/ai/batch/");
            expect(gunzipSync(received.body).toString()).toContain(distinctId);
            yield* storedOnce(distinctId, "$ai_generation");
          }),
      );
    });
  });
});
