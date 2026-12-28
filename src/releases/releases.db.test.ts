import { expect } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";

import type { Sent } from "../server/testing/app.ts";
import { call, onEachDatabase } from "../server/testing/databases.ts";
import { addKey } from "../server/testing/keys.ts";
import { addProject } from "../server/testing/projects.ts";
import { Releases } from "./releases.ts";

const KEY = "phx_releases_key";
const BASE = "/api/projects/1/error_tracking";

const send = (path: string, sent: Sent = {}) =>
  Effect.map(
    call(
      `${BASE}${path}`,
      { ...sent, headers: { authorization: `Bearer ${KEY}` } },
      {},
    ),
    ({ status, body }) => ({ status, body }),
  );

const post = (path: string, body: unknown) =>
  send(path, { method: "POST", body: JSON.stringify(body) });

const get = (path: string) => send(path);

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null && name in value
    ? Object.entries(value).find(([key]) => key === name)?.[1]
    : undefined;

const decodePage = Schema.decodeUnknownSync(
  Schema.Struct({
    count: Schema.Finite,
    next: Schema.NullOr(Schema.String),
    previous: Schema.NullOr(Schema.String),
    results: Schema.Array(Schema.Struct({ version: Schema.String })),
  }),
);

const text = (value: unknown): string =>
  typeof value === "string" ? value : "";

const seedShop = Effect.gen(function* () {
  yield* addProject("phc_shop");
  yield* addKey(KEY, { scopedTeams: [1] });
});

const page = (path: string) =>
  Effect.map(get(path), ({ body }) => {
    const decoded = decodePage(body);
    return {
      count: decoded.count,
      versions: decoded.results.map((row) => row.version),
      next: decoded.next,
      previous: decoded.previous,
    };
  });

onEachDatabase("Releases", (it) => {
  it.effect("creates a release once per hash, and finds it by its hash", () =>
    Effect.gen(function* test() {
      yield* seedShop;
      const created = yield* post("/releases", {
        hash_id: "abc123",
        version: "abc123",
        project: "shop",
        metadata: { git: { branch: "main" } },
      });
      expect(created).toMatchObject({
        status: 201,
        body: { hash_id: "abc123", version: "abc123", project: "shop" },
      });
      expect(yield* get("/releases/hash/abc123")).toMatchObject({
        status: 200,
        body: { id: field(created.body, "id"), team_id: 1 },
      });
      expect(
        yield* post("/releases", {
          hash_id: "abc123",
          version: "again",
          project: "shop",
        }),
      ).toMatchObject({ status: 400, body: { code: "release_hash_in_use" } });
    }),
  );

  it.effect(
    "answers 404 for a hash it hasn't seen, so the CLI creates the release",
    () =>
      Effect.gen(function* test() {
        yield* seedShop;
        expect((yield* get("/releases/hash/nope")).status).toBe(404);
      }),
  );

  it.effect("takes a build number as the version", () =>
    Effect.gen(function* test() {
      yield* seedShop;
      expect(
        yield* post("/releases", { version: 14, project: 7 }),
      ).toMatchObject({ status: 201, body: { version: "14", project: "7" } });
      expect(
        yield* post("/releases", { version: 0, project: "shop" }),
      ).toMatchObject({ status: 400, body: { detail: "Version is required" } });
    }),
  );

  it.effect("pages releases, newest first, and filters them by version", () =>
    Effect.gen(function* test() {
      yield* seedShop;
      for (const version of ["1.0.0", "1.0.1", "2.0.0"]) {
        expect(
          (yield* post("/releases", { version, project: "shop" })).status,
        ).toBe(201);
      }
      expect(yield* page("/releases/")).toEqual({
        count: 3,
        versions: ["2.0.0", "1.0.1", "1.0.0"],
        next: null,
        previous: null,
      });
      const first = yield* page("/releases/?limit=2");
      expect(first).toMatchObject({
        count: 3,
        versions: ["2.0.0", "1.0.1"],
        previous: null,
      });
      const next = new URL(first.next ?? "https://openhawk.test/");
      expect([
        next.searchParams.get("limit"),
        next.searchParams.get("offset"),
      ]).toEqual(["2", "2"]);
      const second = yield* page("/releases/?limit=2&offset=2");
      expect(second).toMatchObject({ versions: ["1.0.0"], next: null });
      expect(second.previous).toContain("offset=0");
      expect(yield* page("/releases/?version=1.0.1")).toMatchObject({
        count: 1,
        versions: ["1.0.1"],
      });
    }),
  );

  it.effect("filters releases by exact project name, and by version too", () =>
    Effect.gen(function* test() {
      yield* seedShop;
      for (const [version, project] of [
        ["1", "shop"],
        ["1", "shop-admin"],
        ["2", "shop"],
      ]) {
        expect((yield* post("/releases", { version, project })).status).toBe(
          201,
        );
      }
      expect(yield* page("/releases/?project=nope")).toMatchObject({
        count: 0,
        versions: [],
      });
      expect(yield* page("/releases/?project=shop-admin")).toMatchObject({
        count: 1,
        versions: ["1"],
      });
      expect(yield* page("/releases/?project=shop&version=1")).toMatchObject({
        count: 1,
        versions: ["1"],
      });
      const shop = yield* page("/releases/?project=shop&limit=1");
      expect(shop).toMatchObject({ count: 2, versions: ["2"] });
      expect(shop.next).toContain("project=shop");
      const both = yield* get("/releases/?project=shop&version=1");
      expect(both.body).toMatchObject({ results: [{ project: "shop" }] });
    }),
  );

  it.effect("returns a release's Git remote URL over HTTP", () =>
    Effect.gen(function* test() {
      yield* seedShop;
      const git = {
        branch: "main",
        remote_url: "https://example.test/a.git",
      };
      const created = yield* post("/releases", {
        version: "1",
        project: "shop",
        metadata: { git },
      });
      expect(created.body).toMatchObject({ metadata: { git } });
      expect(
        yield* get(`/releases/${text(field(created.body, "id"))}/`),
      ).toMatchObject({
        status: 200,
        body: { metadata: { git } },
      });
      expect((yield* get("/releases/")).body).toMatchObject({
        results: [{ metadata: { git } }],
      });
    }),
  );

  it.effect(
    "stores a Git remote URL without its user, password and token",
    () =>
      Effect.gen(function* test() {
        yield* seedShop;
        const plain = [
          [
            "https://ada:p@ss@git.test/a.git?token=t#token=t",
            "https://git.test/a.git",
          ],
          ["//x-access-token:t@git.test/a.git", "//git.test/a.git"],
          ["https://git.test/@acme/a.git", "https://git.test/@acme/a.git"],
          ["git@git.test:acme/a.git", "git@git.test:acme/a.git"],
        ] as const;
        const releases = yield* Releases;
        for (const [index, [sent, stored]] of plain.entries()) {
          const hash = `hash-${index}`;
          yield* post("/releases", {
            hash_id: hash,
            version: "1",
            project: "shop",
            metadata: { git: { branch: "main", remote_url: sent }, ci: "test" },
          });
          const release = yield* releases.byHash(1, hash);
          expect(Option.getOrThrow(release).metadata).toEqual({
            git: { branch: "main", remote_url: stored },
            ci: "test",
          });
        }
      }),
  );

  it.effect("stores metadata as sent: null when left out, {} when empty", () =>
    Effect.gen(function* test() {
      yield* seedShop;
      const sent = [
        { version: "1", project: "shop" },
        { version: "2", project: "shop", metadata: {} },
        { version: "3", project: "shop", metadata: null },
      ];
      const created = yield* Effect.forEach(sent, (body) =>
        post("/releases", body),
      );
      expect(created.map(({ body }) => field(body, "metadata"))).toEqual([
        null,
        {},
        null,
      ]);
      expect(
        (yield* get(`/releases/${text(field(created[0]?.body, "id"))}/`)).body,
      ).toMatchObject({ metadata: null });
      expect((yield* get("/releases/")).body).toMatchObject({
        results: [{ metadata: null }, { metadata: {} }, { metadata: null }],
      });
    }),
  );

  it.effect("needs a version and a project", () =>
    Effect.gen(function* test() {
      yield* seedShop;
      expect((yield* post("/releases", { project: "shop" })).status).toBe(400);
      expect((yield* post("/releases", { version: "1" })).status).toBe(400);
    }),
  );

  it.effect("makes up a hash for a release created without one", () =>
    Effect.gen(function* test() {
      yield* seedShop;
      const created = yield* post("/releases", {
        version: "1.0.0",
        project: "shop",
      });
      expect(created.status).toBe(201);
      expect(text(field(created.body, "hash_id"))).toMatch(
        /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u,
      );
    }),
  );

  it.effect("makes up a hash for each release sent with an empty one", () =>
    Effect.gen(function* test() {
      yield* seedShop;
      const hashes = yield* Effect.forEach(["1", "2"], (version) =>
        Effect.map(
          post("/releases", { version, project: "shop", hash_id: "" }),
          ({ status, body }) => {
            expect(status).toBe(201);
            return text(field(body, "hash_id"));
          },
        ),
      );
      expect(hashes).not.toContain("");
      expect(new Set(hashes).size).toBe(2);
    }),
  );

  it.effect("keeps each project's releases apart", () =>
    Effect.gen(function* test() {
      const releases = yield* Releases;
      yield* addProject("phc_shop");
      yield* addProject("phc_other");
      const release = {
        hashId: "abc",
        version: "1",
        project: "shop",
        metadata: null,
      };
      const own = Option.getOrThrow(
        yield* releases.create({ ...release, projectId: 1 }),
      );
      const other = Option.getOrThrow(
        yield* releases.create({ ...release, projectId: 2 }),
      );
      expect(yield* releases.byHash(1, "abc")).toEqual(Option.some(own));
      expect(yield* releases.byHash(2, "abc")).toEqual(Option.some(other));
      expect(yield* releases.get(1, own.id.toUpperCase())).toEqual(
        Option.some(own),
      );
      expect(yield* releases.get(1, other.id)).toEqual(Option.none());
      expect(yield* releases.known(1, [other.id, own.id])).toEqual([own.id]);
      expect(yield* releases.known(1, [])).toEqual([]);
    }),
  );
});
