import { Clock, Data, Effect } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import { Atom } from "effect/reactivity";

import {
  TEST_ERROR_PATH,
  TEST_ERROR_TYPE,
  testErrorBatch,
} from "@/server/errors/test-error";

import { action, api } from "./atoms.ts";
import { issueKeys } from "./issues.ts";
import type { Services } from "./request.ts";
import { Origin } from "./request.ts";

export const FIRST_RUN_POLL_MS = 20_000;
export const FIRST_EVENT_POLL_MS = 2000;

const SEND_BACKOFF_MS = [
  1000, 2000, 4000, 8000, 15_000, 30_000, 30_000, 30_000, 30_000, 30_000,
] as const;
const CHECK_BACKOFF_MS = Array.from({ length: 9 }, () => 1000);

class TestErrorRejected extends Data.TaggedError("TestErrorRejected")<{
  readonly message: string;
}> {}

const currentToken = (projectId: number) =>
  Effect.map(
    api((client) =>
      client.projectAdmin.getProject({
        params: { project_id: String(projectId) },
      }),
    ),
    (project) => project.api_token,
  );

const arrived = (projectId: number) =>
  api((client) =>
    client.projects.queryIssues({
      params: { project_id: String(projectId) },
      payload: {
        status: "all",
        filterTestAccounts: false,
        orderBy: "last_seen",
        limit: 100,
      },
    }),
  ).pipe(
    Effect.map(({ results }) =>
      results.some(({ name }) => name === TEST_ERROR_TYPE),
    ),
    Effect.catchDefect(() => Effect.succeed(null)),
    Effect.orElseSucceed(() => null),
  );

export class TestErrorUnconfirmed extends Data.TaggedError(
  "TestErrorUnconfirmed",
)<{
  readonly reason: "pending" | "unavailable";
}> {
  public override readonly message =
    this.reason === "pending"
      ? "The test error was sent but hasn't arrived yet. Check again in a moment."
      : "The test error was sent, but we couldn't verify its arrival. Check again later.";
}

const poll = (
  projectId: number,
  pauses: readonly number[],
): Effect.Effect<void, TestErrorUnconfirmed, Services> =>
  Effect.flatMap(arrived(projectId), (received) => {
    if (received === true) {
      return Effect.void;
    }
    const [next, ...rest] = pauses;
    if (next === undefined) {
      return Effect.fail(
        new TestErrorUnconfirmed({
          reason: received === false ? "pending" : "unavailable",
        }),
      );
    }
    return Effect.andThen(Effect.sleep(next), poll(projectId, rest));
  });

export const checkTestError = (projectId: number) =>
  poll(projectId, CHECK_BACKOFF_MS);

export const sendTestError = (
  projectId: number,
  onSent: () => void,
): Effect.Effect<void, unknown, Services> =>
  Effect.gen(function* send() {
    const token = yield* currentToken(projectId);
    const uuid = crypto.randomUUID();
    const sentAt = new Date(yield* Clock.currentTimeMillis);
    const origin = yield* Origin;
    const http = yield* HttpClient.HttpClient;
    const response = yield* http
      .execute(
        HttpClientRequest.post(new URL(TEST_ERROR_PATH, origin)).pipe(
          HttpClientRequest.bodyText(
            JSON.stringify(testErrorBatch(token, uuid, sentAt)),
            "text/plain",
          ),
        ),
      )
      .pipe(
        Effect.mapError((error) =>
          error.reason instanceof HttpClientError.TransportError
            ? error.reason.cause
            : error,
        ),
      );
    if (response.status < 200 || response.status > 299) {
      return yield* new TestErrorRejected({
        message: `The test error was refused with status ${response.status}.`,
      });
    }
    onSent();
    return yield* poll(projectId, SEND_BACKOFF_MS);
  });

export type TestErrorRun =
  | { readonly kind: "check" }
  | { readonly kind: "send"; readonly onSent: () => void };

export const testErrorAtom = Atom.family((projectId: number) =>
  action(
    (run: TestErrorRun) =>
      run.kind === "check"
        ? checkTestError(projectId)
        : sendTestError(projectId, run.onSent),
    () => [issueKeys.exists(projectId), issueKeys.lists(projectId)],
  ),
);
