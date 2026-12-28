import { readFile } from "node:fs/promises";
import path from "node:path";

import { expect } from "@effect/vitest";
import { Effect, Exit } from "effect";

import { onDatabases, portableSql } from "../testing/databases.ts";
import { backup, restore } from "../testing/identity-backup.ts";
import {
  cutCandidates,
  eraseEvents,
  publisher,
  startWithMergedPeople,
  visits,
  withWriter,
} from "../testing/identity-lake.ts";
import type { BuildWriter } from "./identity-build.ts";
import { identityState } from "./identity-log.ts";
import {
  collectIdentityBuilds,
  compactIdentityBuild,
  runIdentityPublisher,
} from "./identity-publisher.ts";

const GUIDE = path.join(import.meta.dirname, "../../../docs/maintenance.md");

const followTheGuide = Effect.gen(function* () {
  const guide = yield* Effect.promise(() => readFile(GUIDE, "utf8"));
  const steps =
    /```sql\n(?<sql>\s*delete .*?)```/su.exec(guide)?.groups?.["sql"] ?? "";
  for (const statement of steps.split(";").filter((text) => text.trim())) {
    yield* portableSql(statement);
  }
});

const publish = (writer: BuildWriter) =>
  publisher((lake) =>
    runIdentityPublisher(writer, lake, new Date(60_000), { recheckMs: 0 }),
  );

const compact = (writer: BuildWriter) =>
  publisher((lake) =>
    compactIdentityBuild(1, writer, lake, {
      soft: { rows: 1, bytes: 1, files: 1 },
      worker: "publisher",
    }),
  );

const replaceBuild = (writer: BuildWriter, erased: string) =>
  Effect.gen(function* () {
    yield* eraseEvents(erased);
    yield* publish(writer);
    yield* compact(writer);
    yield* collectIdentityBuilds(writer, { graceMs: 0 });
  });

onDatabases(["postgres"])("The guide's steps after a restore", (it) => {
  it.effect("bring back queries when the backup's identity build is gone", () =>
    withWriter((writer) =>
      Effect.gen(function* () {
        yield* startWithMergedPeople;
        yield* publish(writer);
        yield* eraseEvents("a50");
        yield* publish(writer);
        yield* compact(writer).pipe(
          cutCandidates("swap", "before"),
          Effect.exit,
        );
        yield* backup;
        yield* compact(writer);
        yield* replaceBuild(writer, "a51");
        yield* replaceBuild(writer, "a52");
        yield* restore;
        yield* publish(writer);
        yield* publish(writer);
        expect(Exit.isFailure(yield* Effect.exit(visits))).toBe(true);
        const restored = yield* identityState(1);
        yield* followTheGuide;
        const people = ["a1=d:u1", "u1=d:u1", "a2=d:u2", "alone=d:alone"];
        expect(yield* visits).toEqual(people);
        yield* publish(writer);
        yield* publish(writer);
        expect(yield* visits).toEqual(people);
        const rebuilt = yield* identityState(1);
        expect(rebuilt?.build?.id).toBeDefined();
        expect(rebuilt?.build?.id).not.toBe(restored?.build?.id);
        expect(rebuilt?.published).toBe(rebuilt?.head);
      }),
    ),
  );
});
