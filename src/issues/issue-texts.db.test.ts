import { expect, it as test } from "@effect/vitest";
import { Effect, Option } from "effect";

import {
  failingD1,
  onEachDatabase,
  portableSql,
} from "../server/testing/databases.ts";
import { addProject } from "../server/testing/projects.ts";
import { scriptedPg } from "../server/testing/scripted-pg.ts";
import { Issues } from "./issues.ts";

const EVER = "2000-01-01T00:00:00.000Z";

onEachDatabase("The texts of issues", (it) => {
  it.effect("reads long texts whole only for one issue", () =>
    Effect.gen(function* () {
      const issues = yield* Issues;
      yield* addProject("phc_a");
      for (const [fingerprint, seen] of [
        ["long", "2026-12-02T00:00:00.000Z"],
        ["fits", "2026-12-01T00:00:00.000Z"],
      ] as const) {
        yield* portableSql(`insert into error_issues
          (project_id, fingerprint, first_seen, last_seen, occurrences)
          values (1, '${fingerprint}', '${seen}', '${seen}', 3)`);
      }
      const name = "🦔".repeat(300);
      const description = `Checkout ${"é".repeat(5000)}`;
      const cut = `${description.slice(0, 271)}… [truncated from 5009 chars]`;
      yield* portableSql(`update error_issues set
        name = '${name}🦔', description = '${description}'
        where fingerprint = 'long'`);
      yield* portableSql(`update error_issues set
        name = '${name}', description = 'short' where fingerprint = 'fits'`);
      const [key] = yield* issues.byFingerprint(1, ["long"]);
      const { id } = yield* Effect.fromNullishOr(key);
      const filter = { projectId: 1, status: null };
      const match = {
        ...filter,
        fingerprints: ["long", "fits"],
        firstSeenAfter: null,
      };
      const short = [
        {
          fingerprint: "long",
          name: `${"🦔".repeat(272)}… [truncated from 301 chars]`,
          description: cut,
        },
        { fingerprint: "fits", name, description: "short" },
      ];
      expect(
        yield* issues.page({ ...filter, seenSince: EVER, limit: 9, offset: 0 }),
      ).toMatchObject(short);
      const matching = yield* issues.matching(match);
      expect(
        matching.toSorted((left) => (left.fingerprint === "long" ? -1 : 1)),
      ).toMatchObject(short);
      expect(Option.getOrThrow(yield* issues.get(1, id))).toMatchObject({
        name: `${name}🦔`,
        description,
      });
      const mentioning = (word: string) =>
        issues.mentioning({
          ...filter,
          seenSince: EVER,
          firstSeenAfter: null,
          words: [word],
          id: null,
          after: null,
          limit: 9,
        });
      expect(yield* mentioning("checkout")).toMatchObject([
        { fingerprint: "long", name, description: description.slice(0, 300) },
      ]);
      expect(yield* mentioning("truncated")).toEqual([]);
    }),
  );
});

test.effect("asks a database for no text when it ranks issues", () =>
  Effect.gen(function* () {
    const { database: d1, seen } = yield* failingD1([]);
    for (const database of [
      d1,
      scriptedPg((statement) => {
        seen.sent.push(statement);
        return Effect.succeed([]);
      }),
    ]) {
      yield* Effect.flatMap(Issues, (issues) =>
        issues.ranked({
          projectId: 1,
          fingerprints: ["one"],
          status: null,
          firstSeenAfter: null,
        }),
      ).pipe(Effect.provide(database));
    }
    expect(seen.sent).toHaveLength(2);
    for (const statement of seen.sent) {
      expect(statement).toMatch(/^\s*select [^*]*first_seen[^*]*error_issues/u);
      expect(statement).not.toMatch(/name|description/u);
    }
  }).pipe(Effect.scoped),
);
