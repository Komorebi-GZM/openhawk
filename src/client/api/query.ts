import { Data, Effect } from "effect";

import type { QueryBody } from "@/server/api/request-bodies";

import { api } from "./atoms.ts";
import type { Api, Client } from "./request.ts";

type QueryAnswer = Effect.Success<ReturnType<Client["projects"]["query"]>>;

class UnexpectedAnswer extends Data.TaggedError("UnexpectedAnswer")<{
  readonly kind: string;
}> {}

export const runQuery = <Answer extends QueryAnswer>(
  projectId: number,
  query: (typeof QueryBody.Type)["query"],
  isAnswer: (answer: QueryAnswer) => answer is Answer,
): Effect.Effect<Answer, unknown, Api> =>
  Effect.flatMap(
    api((client) =>
      client.projects.query({
        params: { project_id: String(projectId) },
        payload: { query },
      }),
    ),
    (answer) =>
      isAnswer(answer)
        ? Effect.succeed(answer)
        : Effect.fail(new UnexpectedAnswer({ kind: query.kind })),
  );
