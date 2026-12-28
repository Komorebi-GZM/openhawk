import { describe, expect, it } from "@effect/vitest";
import type { EveryAppResources } from "@every-app/sdk";
import { expectTypeOf } from "vitest";

import manifest, { manifests } from "../../everyapp.config.ts";
import type * as worker from "../server.ts";
import { CAPTURE_METHODS, FLAGS_METHODS } from "./ingest/cors.ts";
import {
  AI_V1_PATHS,
  CAPTURE_PATHS,
  CAPTURE_V1_PATHS,
  DECIDE_PATHS,
  FLAGS_PATHS,
} from "./ingest/sdk-paths.ts";

const classesOf = ({ resources }: (typeof manifests)["d1" | "postgres"]) =>
  resources.durableObjects.map(({ className }) => className);

const publicMethods = (path: string): readonly string[] | undefined =>
  manifest.public.find((route) => route.path === path)?.methods;

const under = (path: string) => path.startsWith("/i/");

describe("everyapp.config.ts", () => {
  it("opens every capture path to the methods a preflight names, with and without a trailing slash", () => {
    for (const path of CAPTURE_PATHS.filter((each) => !under(each))) {
      expect(publicMethods(path)).toEqual(CAPTURE_METHODS.split(","));
      expect(publicMethods(`${path}/`)).toEqual(CAPTURE_METHODS.split(","));
    }
  });

  it("opens the flags paths to every method their handler answers", () => {
    for (const path of [...FLAGS_PATHS, ...DECIDE_PATHS]) {
      for (const each of [path, `${path}/`]) {
        expect(new Set(publicMethods(each))).toEqual(
          new Set(FLAGS_METHODS.split(",")),
        );
      }
    }
  });

  it("opens the whole API to every method, which checks its own keys and members", () => {
    expect(publicMethods("/api/**")).toEqual([
      "GET",
      "HEAD",
      "OPTIONS",
      "POST",
      "PATCH",
      "PUT",
      "DELETE",
    ]);
  });

  it("lists EveryApp's members, to cut a removed member's keys off", () => {
    expect(manifest.capabilities).toEqual({
      members: {
        access: "read",
        why: "A personal API key works only while the member who made it is still in the organization.",
      },
    });
  });

  it("opens everything under /i/ to the same methods with one path", () => {
    expect(
      [...CAPTURE_PATHS, ...CAPTURE_V1_PATHS, ...AI_V1_PATHS].filter((each) =>
        under(each),
      ),
    ).toEqual([
      "/i/v0/e",
      "/i/v0/ai/batch",
      "/i/v1/analytics/events",
      "/i/v1/ai/events",
    ]);
    expect(publicMethods("/i/**")).toEqual(CAPTURE_METHODS.split(","));
  });

  it("serves the SDK's config, flag definitions and lazy-loaded scripts to GET and preflight", () => {
    for (const path of [
      "/array/*/config*",
      "/flags/definitions",
      "/static/**",
    ]) {
      expect(publicMethods(path)).toEqual(["GET", "OPTIONS"]);
    }
  });

  it("opens nothing else", () => {
    expect(manifest.public).toHaveLength(
      2 *
        (CAPTURE_PATHS.filter((each) => !under(each)).length +
          FLAGS_PATHS.length +
          DECIDE_PATHS.length) +
        1 +
        3 +
        1,
    );
  });

  it("stays within the 25 paths Cloudflare Access lets through per host", () => {
    expect(new Set(manifest.public.map((route) => route.path)).size).toBe(
      manifest.public.length,
    );
    expect(manifest.public.length).toBeLessThanOrEqual(25);
  });

  it("stores replays and uploaded source maps in their own R2 buckets", () => {
    const shared = {
      pipelines: [
        {
          name: "EVENTS",
          bucket: "LAKE",
          namespace: "openhawk",
          table: "events_v1",
          rolling: { intervalSeconds: 60 },
          schema: [
            { name: "project_id", type: "int64", required: true },
            { name: "uuid", type: "string", required: true },
            { name: "event", type: "string", required: true },
            { name: "distinct_id", type: "string", required: true },
            { name: "properties", type: "string", required: true },
            { name: "timestamp", type: "timestamp", required: true },
            { name: "received_at", type: "timestamp", required: true },
            { name: "session_id", type: "string", required: false },
            { name: "fingerprint", type: "string", required: false },
            { name: "kind", type: "string", required: true },
            { name: "request_index", type: "int64", required: true },
            { name: "process_person", type: "bool", required: false },
          ],
        },
      ],
      r2: ["REPLAYS", "SYMBOLS", { name: "LAKE", catalog: {}, sql: true }],
    };
    expect(manifests.d1.resources).toEqual({
      ...shared,
      d1: ["DB"],
      durableObjects: [{ name: "BASIN_FOLD", className: "BasinFoldOnD1" }],
    });
    expect(manifests.postgres.resources).toEqual({
      ...shared,
      durableObjects: [{ name: "BASIN_FOLD", className: "BasinFold" }],
      hyperdrive: [
        { name: "HYPERDRIVE", caching: "off", originConnectionLimit: 12 },
      ],
    });
  });

  it("migrates D1 from its own folder", () => {
    expect(manifests.d1.migrations).toEqual({
      engine: "drizzle",
      dialect: "sqlite",
      dir: "drizzle/sqlite",
      config: "drizzle.sqlite.config.ts",
    });
  });

  it("shares no class between the databases, so EveryApp refuses to swap them", () => {
    expect(classesOf(manifests.postgres)).toEqual(["BasinFold"]);
    expect(classesOf(manifests.d1)).toEqual(["BasinFoldOnD1"]);
  });

  it("ships on D1, with that refusal on", () => {
    expect(classesOf(manifest)).toEqual(["BasinFoldOnD1"]);
  });

  it("always exports both classes, so Cloudflare refuses to delete either", () => {
    expectTypeOf<typeof worker>().toHaveProperty("BasinFold");
    expectTypeOf<typeof worker>().toHaveProperty("BasinFoldOnD1");
  });

  it("differs between the databases only in the database", () => {
    const { database, migrations, resources, ...d1 } = manifests.d1;
    expect(manifests.postgres).toMatchObject(d1);
    expect(Object.keys(manifests.postgres).toSorted()).toEqual(
      Object.keys({ ...d1, database, migrations, resources }).toSorted(),
    );
  });

  it("limits Hyperdrive's connections with a key the pinned EveryApp knows", () => {
    expectTypeOf<
      NonNullable<EveryAppResources["hyperdrive"]>[number]
    >().toHaveProperty("originConnectionLimit");
  });

  it("keeps the Worker placed by Postgres in us-east-1", () => {
    expect(manifests.postgres.database).toEqual({
      provider: "postgres",
      region: "aws:us-east-1",
    });
  });
  it("asks for no secret: the deploy makes BASIN_TOKEN for the lake", () => {
    expect("secrets" in manifest).toBe(false);
  });
});
