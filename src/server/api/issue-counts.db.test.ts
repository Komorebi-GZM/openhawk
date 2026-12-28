import { expect } from "@effect/vitest";
import { Clock, Effect } from "effect";

import { capturedErrors } from "../testing/captured-errors.ts";
import { onEachDatabase } from "../testing/databases.ts";

const HOUR = 3_600_000;

const error = (fingerprint: string, value = "boom") => ({
  $exception_list: [{ type: "Error", value }],
  $exception_fingerprint: fingerprint,
});

onEachDatabase("Issues last seen at the same moment", (it) => {
  it.effect("keep their pages when an error arrives from a later clock", () =>
    Effect.gen(function* () {
      const { send, search } = yield* capturedErrors();
      const now = yield* Clock.currentTimeMillis;
      const at = (hours: number) => new Date(now + hours * HOUR).toISOString();
      yield* send(
        ...Array.from({ length: 32 }, (_item, index) => ({
          timestamp: at(-1),
          properties: error(`f${index}`),
        })),
      );
      const page = (offset: number) =>
        search({ orderBy: "last_seen", limit: 16, offset });
      const first = yield* page(0);
      yield* send({ timestamp: at(1), properties: error("ahead") });
      const ids = [...first, ...(yield* page(16))].map(({ id }) => id);
      expect(new Set(ids).size).toBe(32);
    }),
  );
});

onEachDatabase("A search for the ID of an issue", (it) => {
  it.effect("counts all its errors, also when one of them quotes the ID", () =>
    Effect.gen(function* () {
      const { send, search } = yield* capturedErrors();
      yield* send({ properties: error("cart") });
      const id = (yield* search())[0]?.id ?? "";
      yield* send(
        { person: "bob", properties: error("cart", `see ${id}`) },
        { person: "cat", properties: error("other", id) },
      );
      for (const searchQuery of [id, ` ${id.toUpperCase()} `]) {
        expect(yield* search({ searchQuery })).toMatchObject([
          { id, aggregations: { occurrences: 2, users: 2 } },
          { aggregations: { occurrences: 1, users: 1 } },
        ]);
      }
    }),
  );
});

onEachDatabase("A project that leaves out test accounts", (it) => {
  it.effect("isn't given counts with them unless they are asked for", () =>
    Effect.gen(function* () {
      const { ask, capture, search } = yield* capturedErrors();
      yield* capture(error("cart"));
      const id = (yield* search())[0]?.id ?? "";
      yield* ask(
        "",
        {
          test_account_filters: [
            {
              type: "event",
              key: "environment",
              operator: "exact",
              value: "production",
            },
          ],
        },
        "PATCH",
      );
      for (const [path, body] of [
        ["issues", {}],
        ["issue", { issueId: id }],
      ] as const) {
        const query = `error_tracking/query/${path}/`;
        for (const asked of [{}, { filterTestAccounts: true }]) {
          expect(yield* ask(query, { ...body, ...asked })).toMatchObject({
            status: 400,
            body: { attr: "filterTestAccounts" },
          });
        }
        expect(
          yield* ask(query, { ...body, filterTestAccounts: false }),
        ).toMatchObject({ status: 200 });
      }
    }),
  );
});

onEachDatabase("The link of an issue with a fingerprint", (it) => {
  it.effect("leads to the issue that has the fingerprint", () =>
    Effect.gen(function* () {
      const { capture, read, search } = yield* capturedErrors();
      yield* capture(error("cart"), error("other/path"));
      const idOf = (fingerprint: string) =>
        Effect.map(search({ fingerprint }), ([issue]) => issue?.id ?? "");
      const id = yield* idOf("cart");
      const other = yield* idOf("other/path");
      const open = (fingerprint: string) =>
        read(
          `error_tracking/issues/${id}/?${new URLSearchParams({ fingerprint }).toString()}`,
        );
      expect(yield* open("other/path")).toMatchObject({
        status: 308,
        body: { issue_id: other },
      });
      for (const fingerprint of ["cart", "unknown", "", "\0"]) {
        expect(yield* open(fingerprint)).toMatchObject({
          status: 200,
          body: { id },
        });
      }
    }),
  );
});
