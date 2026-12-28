import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { withIssueArchive } from "../testing/issue-archive.ts";
import {
  call,
  personIdOf,
  query,
  resetPersons,
} from "../testing/persons-fixture.ts";
import { PersonDeletionStatus } from "./api-schemas.ts";

beforeEach(() => resetPersons);

const Page = Schema.Struct({
  count: Schema.Finite,
  results: Schema.Array(PersonDeletionStatus),
});

const deletions = (search = "") =>
  Effect.gen(function* () {
    const { status, body } = yield* call(
      `/1/persons/deletion_status/${search}`,
    );
    expect(status).toBe(200);
    const { count, results } = yield* Schema.decodeUnknownEffect(Page)(body);
    expect(count).toBe(results.length);
    return results.map((row) => [
      row.person_uuid,
      row.status,
      row.delete_verified_at,
    ]);
  });

const remove = (id: string, search = "") =>
  withIssueArchive(call(`/1/persons/${id}/${search}`, { method: "DELETE" }));

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "a deleted person's events",
  (it) => {
    it.effect("show as pending until they are erased", () =>
      Effect.gen(function* () {
        const id = yield* personIdOf("user-1");
        const other = yield* personIdOf("user-2");
        yield* remove(id, "?delete_events=true");
        yield* remove(other);
        const pending = [[id, "pending", null]];
        expect(yield* deletions()).toEqual(pending);
        expect(yield* deletions(`?person_uuid=${id}`)).toEqual(pending);
        expect(yield* deletions(`?person_uuid=${other}`)).toEqual([]);
        expect(yield* deletions("?status=completed")).toEqual([]);
        yield* query(
          "update event_deletions set delete_verified_at = '2026-12-30T00:00:00Z'",
        );
        expect(yield* deletions("?status=pending")).toEqual([]);
        expect(yield* deletions("?status=completed")).toEqual([
          [id, "completed", expect.stringMatching(/^2026-12-30T00:00:00/u)],
        ]);
      }),
    );

    it.effect.each(["?status=soon", "?person_uuid=soon"])(
      "refuse %s",
      (search) =>
        Effect.gen(function* () {
          const { status } = yield* call(
            `/1/persons/deletion_status/${search}`,
          );
          expect(status).toBe(400);
        }),
    );
  },
);
