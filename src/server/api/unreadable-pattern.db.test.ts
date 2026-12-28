import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { call, onEachDatabase } from "../testing/databases.ts";
import { addKey } from "../testing/keys.ts";
import { seedPerson } from "../testing/persons.ts";
import { addProject } from "../testing/projects.ts";
import { seedRecording } from "../testing/recordings.ts";

const KEY = "phx_pattern";

const tooManyRepeats = (key: string, type: string) =>
  JSON.stringify([{ type, key, operator: "regex", value: "a{1001}" }]);

onEachDatabase("a pattern that only the database refuses", (it) => {
  it.effect.each([
    ["persons", tooManyRepeats("email", "person")],
    ["session_recordings", tooManyRepeats("email", "person")],
    ["session_recordings", tooManyRepeats("visited_page", "recording")],
  ] as const)("answers 400 to %s?properties=%s", ([path, properties]) =>
    Effect.gen(function* () {
      yield* addProject("phc_pattern");
      yield* addKey(KEY);
      yield* seedPerson(1, { ids: ["ann"], properties: { email: "ann@x.io" } });
      yield* seedRecording("s-1", {
        distinctId: "ann",
        blocks: [{ url: "https://x.io/" }],
      });
      const query = new URLSearchParams({
        properties,
        date_from: "1970-01-01",
      });
      const answer = yield* call(
        `/api/projects/1/${path}/?${query}`,
        { headers: { authorization: `Bearer ${KEY}` } },
        {},
      );
      expect(answer).toMatchObject({
        status: 400,
        body: { type: "validation_error", attr: "properties" },
      });
    }),
  );
});
