import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import type * as app from "../testing/app.ts";
import { call, onEachDatabase, portableSql } from "../testing/databases.ts";
import { listed, signedIn } from "../testing/users.ts";
import { ProjectPage } from "./account-schemas.ts";
import { ProjectDetail } from "./project-schemas.ts";

const decodeDetail = Schema.decodeUnknownSync(ProjectDetail);
const decodePage = Schema.decodeUnknownSync(ProjectPage);

const ask = (path: string, method: app.Sent["method"] = "GET", body?: object) =>
  call(
    `/api${path}`,
    { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
    { user: signedIn("olive", "owner"), members: [listed("olive", "owner")] },
  );

onEachDatabase("a project's name", (it) => {
  it.effect("belongs to one project, however it was made", () =>
    Effect.gen(function* test() {
      const make = (body: object) => ask("/projects/", "POST", body);
      const rename = (id: number, name: string) =>
        ask(`/projects/${id}/`, "PATCH", { name });
      const names = Effect.map(ask("/projects/"), ({ body }) =>
        decodePage(body).results.map((project) => project.name),
      );
      expect(yield* names).toEqual(["Default project"]);
      const second = decodeDetail((yield* make({})).body);
      expect(second.name).toBe("Default project 2");
      const pilots = yield* Effect.all(
        [make({ name: "Pilot" }), make({ name: "PILOT" })],
        { concurrency: "unbounded" },
      );
      expect(new Set(pilots.map(({ status }) => status))).toEqual(
        new Set([201, 409]),
      );
      expect((yield* rename(second.id, "pilot")).status).toBe(409);
      expect((yield* rename(second.id, "Shop")).status).toBe(200);
      expect((yield* make({ name: "shop" })).status).toBe(409);
      expect(yield* names).toHaveLength(3);
      expect(
        yield* portableSql(
          "select id from projects where coalesce(name_key, '') = ''",
        ),
      ).toEqual([]);
    }),
  );
});
