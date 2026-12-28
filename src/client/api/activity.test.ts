import { expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { pagingOf } from "@/client/lib/search-params";

import { personEventsAtom } from "./activity.ts";
import { read } from "./atoms.ts";
import { ORIGIN, fakeApi } from "./testing/fake-api.ts";

const EventsAsked = Schema.fromJsonString(
  Schema.Struct({
    query: Schema.Struct({
      kind: Schema.Literal("EventsQuery"),
      select: Schema.Array(Schema.String),
      personId: Schema.String,
      after: Schema.String,
      before: Schema.String,
      limit: Schema.Finite,
    }),
  }),
);
type Asked = (typeof EventsAsked.Type)["query"];

const CURSOR =
  "2026-12-20T10:00:00.000000Z|00000000-0000-4000-8000-000000000001";

const answering = (
  asked: Asked[],
  rowsOf: (query: Asked) => readonly (readonly (string | null)[])[],
) =>
  fakeApi(ORIGIN, async (request) => {
    const { query } = Schema.decodeUnknownSync(EventsAsked)(
      await request.text(),
    );
    const { limit, select } = query;
    asked.push(query);
    const more = !query.before.includes("|");
    return Response.json({
      columns: select,
      types: select.map(() => "String"),
      results: rowsOf(query),
      hogql: "",
      hasMore: more,
      limit,
      offset: 0,
      nextCursor: more ? CURSOR : null,
    });
  });

const row = (uuid: string) => [
  uuid,
  "$pageview",
  "ada",
  "2026-12-20T10:00:00.000000Z",
  null,
];

const eventsOf = (projectId: number, page: number, size: number) =>
  read(
    personEventsAtom({
      projectId,
      personId: "someone",
      range: 1,
      paging: pagingOf(page, size),
    }),
  );

it.effect("a person's later events keep the start of the first page", () => {
  const asked: Asked[] = [];
  return Effect.gen(function* test() {
    const { rows } = yield* eventsOf(7, 2, 1);
    expect(rows.map(({ uuid }) => uuid)).toEqual([CURSOR]);
    expect(asked.map(({ before }) => before)).toEqual([
      "9999-12-31T23:59:59Z",
      CURSOR,
    ]);
    expect(new Set(asked.map(({ after }) => after)).size).toBe(1);
  }).pipe(Effect.provide(answering(asked, ({ before }) => [row(before)])));
});

it.effect("fills a page the server cut short from the next cursor", () => {
  const asked: Asked[] = [];
  return Effect.gen(function* test() {
    const page = yield* eventsOf(8, 1, 25);
    expect(page.rows).toHaveLength(2);
    expect(page.next).toBeNull();
    expect(asked.map(({ limit }) => limit)).toEqual([25, 24]);
    expect(asked[0]?.select).toContain(
      "JSONExtractString(properties, '$el_text')",
    );
  }).pipe(Effect.provide(answering(asked, ({ before }) => [row(before)])));
});
