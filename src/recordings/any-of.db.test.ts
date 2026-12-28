import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { onEachDatabase } from "../server/testing/databases.ts";
import { seedPerson } from "../server/testing/persons.ts";
import { addProject } from "../server/testing/projects.ts";
import { seedRecording } from "../server/testing/recordings.ts";
import { Recordings } from "./recordings.ts";
import type { AnyOf, RecordingPage } from "./recordings.ts";

const EVERY: RecordingPage = {
  projectId: 1,
  now: "2026-12-20T12:00:00.000Z",
  from: null,
  to: null,
  personUuid: null,
  distinctIds: [],
  sessionIds: [],
  personFilters: [],
  pageFilters: [],
  anyOf: null,
  order: "start_time",
  direction: "DESC",
  after: null,
  limit: 100,
  offset: 0,
};

const contains = (key: string, value: string) => ({
  key,
  value,
  operator: "icontains" as const,
});

const not = (filter: ReturnType<typeof contains>) => ({
  ...filter,
  operator: "not_icontains" as const,
});

const any = (asked: Partial<AnyOf>) => ({
  anyOf: { personFilters: [], pageFilters: [], sessionIds: [], ...asked },
});

const listed = (page: Partial<RecordingPage>) =>
  Effect.gen(function* () {
    const recordings = yield* Recordings;
    const rows = yield* recordings.page({ ...EVERY, ...page });
    return rows.map(({ sessionId }) => sessionId);
  });

const second = (at: number) =>
  `2026-12-10T10:00:${String(at).padStart(2, "0")}.000Z`;

onEachDatabase("Recordings that match any filter", (it) => {
  it.effect("match any of the filters, within the ones that always apply", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* seedPerson(1, {
        ids: ["Anna-1"],
        properties: { email: "ann@shop.test", distinct_id: "a property" },
      });
      yield* seedPerson(2, {
        ids: ["p2"],
        properties: { email: "ben@corp.test" },
      });
      yield* seedRecording("one", { distinctId: "Anna-1" });
      yield* seedRecording("two", {
        distinctId: "p2",
        start: second(1),
        blocks: [
          { url: "https://a.test/first" },
          { url: "https://a.test/Second" },
        ],
      });
      yield* seedRecording("three", { distinctId: "p3", start: second(2) });
      const ann = contains("email", "ANN@");
      const page = contains("visited_page", "second");
      const nowhere = contains("visited_page", "nowhere");
      const cases = [
        [any({ personFilters: [ann], pageFilters: [page] }), ["two", "one"]],
        [any({ personFilters: [ann], pageFilters: [nowhere] }), ["one"]],
        [
          any({ personFilters: [ann], sessionIds: ["three"] }),
          ["three", "one"],
        ],
        [any({ pageFilters: [page, nowhere] }), ["two"]],
        [any({ pageFilters: [not(page), nowhere] }), ["three", "one"]],
        [any({ personFilters: [not(ann)] }), ["three", "two"]],
        [any({ personFilters: [contains("distinct_id", "anna")] }), ["one"]],
        [any({ personFilters: [contains("distinct_id", "property")] }), []],
        [{ personFilters: [contains("distinct_id", "P3")] }, ["three"]],
        [
          {
            ...any({ personFilters: [ann], pageFilters: [page] }),
            personFilters: [not(contains("email", "@corp.test"))],
          },
          ["one"],
        ],
        [
          any({
            personFilters: Array.from({ length: 12 }, () => ann),
            pageFilters: [page],
          }),
          ["two", "one"],
        ],
      ] as const;
      for (const [filters, names] of cases) {
        for (const order of ["start_time", "click_count"] as const) {
          expect(
            (yield* listed({ ...filters, order })).toSorted(),
            `${order} ${JSON.stringify(filters)}`,
          ).toEqual([...names].toSorted());
        }
      }
      const either = any({ personFilters: [ann], pageFilters: [page] });
      expect(yield* listed({ ...either, limit: 1 })).toEqual(["two"]);
      expect(yield* listed({ ...either, limit: 1, offset: 1 })).toEqual([
        "one",
      ]);
    }),
  );
});
