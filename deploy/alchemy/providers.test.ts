import * as Cloudflare from "@alchemy.run/cloudflare";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Alchemy from "alchemy";
import { ArtifactStore, createArtifactStore } from "alchemy/Artifacts";
import { AuthProviders } from "alchemy/Auth";
import { deploy } from "alchemy/Deploy";
import { destroy } from "alchemy/Destroy";
import { layerNonInteractive } from "alchemy/Interaction";
import {
  InMemoryService,
  inMemoryState,
  State,
  StateStoreError,
} from "alchemy/State";
import { ConfigProvider, Effect, Exit, Layer, Schema } from "effect";
import { vi } from "vitest";

import { accessGate } from "./access.ts";
import { lake } from "./lake.ts";
import { providers } from "./providers.ts";
import { ACCOUNT, fakeCloudflare } from "./testing.ts";
import { unlock } from "./unlocking.ts";

vi.mock("./sink-token.ts", () => ({
  waitForSinkToken: ({ bucketName }: { readonly bucketName: string }) =>
    Effect.succeed({ bucketName }),
}));

const STAGE = { stage: "openhawk" };

const SETTINGS = {
  name: "openhawk",
  hostname: "hawk.example.com",
  emails: ["owner@example.com"],
};

let account = fakeCloudflare();

beforeEach(() => {
  account = fakeCloudflare();
  vi.stubGlobal("fetch", (input: Request | string, init?: RequestInit) =>
    account.answer(new Request(input, init)),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const environment = Layer.mergeAll(
  Layer.sync(ArtifactStore, createArtifactStore),
  Layer.succeed(AuthProviders, {}),
  layerNonInteractive(),
  inMemoryState(),
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      CLOUDFLARE_API_TOKEN: "token",
    }),
  ),
);

type Saved = NonNullable<Parameters<typeof InMemoryService>[0]>;

const store = (saved: Saved, unsaved?: string) =>
  Layer.succeed(
    State,
    Effect.map(InMemoryService(saved), (state) => ({
      ...state,
      set: (row) =>
        row.fqn === unsaved &&
        "status" in row.value &&
        row.value.status === "created"
          ? Effect.fail(new StateStoreError({ message: "unreachable" }))
          : state.set(row),
    })),
  );

const install = (saved: Saved, unsaved?: string) =>
  Alchemy.Stack(
    "openhawk",
    {
      providers,
      state: store(saved, unsaved),
    },
    Effect.gen(function* () {
      const guarded = Alchemy.RemovalPolicy.protect();
      yield* lake(SETTINGS.name).pipe(guarded);
      yield* Cloudflare.R2.Bucket("Replays", { forceDestroy: true }).pipe(
        guarded,
      );
      yield* Cloudflare.D1.Database("Database", {}).pipe(guarded);
      yield* accessGate(SETTINGS);
    }),
  );

const deployed = (saved: Saved, unsaved?: string) =>
  deploy({ stack: install(saved, unsaved), ...STAGE }).pipe(
    Effect.provide(environment),
    Effect.exit,
  );

const destroyed = (saved: Saved) =>
  destroy({ stack: install(saved), ...STAGE }).pipe(
    Effect.provide(environment),
    Effect.exit,
  );

const unlocked = (saved: Saved) =>
  Effect.gen(function* () {
    const state = yield* yield* State;
    yield* unlock(state, { stack: "openhawk", ...STAGE });
  }).pipe(Effect.provide(store(saved)));

const removed = Effect.fn("removed")(function* (saved: Saved) {
  yield* unlocked(saved);
  expect(Exit.isSuccess(yield* destroyed(saved))).toBe(true);
});

const STORAGE = [
  ["r2/buckets", "openhawk-lake"],
  ["r2/buckets", "openhawk-replays"],
  ["d1/database", "openhawk"],
  ["pipelines/v1/streams", "openhawk_v1_events"],
  ["pipelines/v1/sinks", "openhawk_v1_sink"],
  ["pipelines/v1/pipelines", "openhawk_v1_pipeline"],
] as const;

const addTheirs = () => {
  for (const [kind, name] of STORAGE) {
    account.add(kind, name);
  }
  account.files.set("openhawk-lake", ["theirs"]);
  account.files.set("openhawk-replays", ["theirs"]);
  return new Map(account.things);
};

const decodeToken = Schema.decodeUnknownEffect(
  Schema.Struct({ props: Schema.Struct({ policies: Schema.Unknown }) }),
);

describe("a new install", () => {
  it.live("leaves storage alone that has the names of an install", () =>
    Effect.gen(function* () {
      const theirs = addTheirs();
      const saved = {};
      expect(Exit.isSuccess(yield* deployed(saved))).toBe(true);
      expect(account.things.size).toBeGreaterThan(theirs.size);
      yield* removed(saved);
      expect(account.things).toEqual(theirs);
      expect(account.files.get("openhawk-lake")).toEqual(["theirs"]);
      expect(account.files.get("openhawk-replays")).toEqual(["theirs"]);
    }),
  );

  it.live("stops at an Access application it didn't create", () =>
    Effect.gen(function* () {
      const { hostname: domain, name } = SETTINGS;
      account.add("access/apps", name, { domain });
      const theirs = new Map(account.things);
      const saved = {};
      expect(Exit.isFailure(yield* deployed(saved))).toBe(true);
      expect(Exit.isFailure(yield* deployed(saved))).toBe(true);
      expect(account.things).toEqual(theirs);
    }),
  );

  it.live("stops when an install whose state is gone has its hostname", () =>
    Effect.gen(function* () {
      expect(Exit.isSuccess(yield* deployed({}))).toBe(true);
      const theirs = new Map(account.things);
      expect(Exit.isFailure(yield* deployed({}))).toBe(true);
      expect(account.things).toEqual(theirs);
    }),
  );

  it.live("stops at an application that isn't the one it started", () =>
    Effect.gen(function* () {
      const saved = {};
      yield* deployed(saved, "Members");
      account.rename("access/apps", SETTINGS.name, "theirs");
      const theirs = new Map(account.things);
      expect(String(yield* deployed(saved))).toContain("OwnedBySomeoneElse");
      expect(account.things).toEqual(theirs);
    }),
  );

  it.live("stops at a catalog on its lake that it didn't turn on", () =>
    Effect.gen(function* () {
      const saved: Saved = {};
      yield* deployed(saved);
      Reflect.deleteProperty(saved["openhawk"]?.["openhawk"] ?? {}, "Catalog");
      expect(String(yield* deployed(saved))).toContain("OwnedBySomeoneElse");
    }),
  );

  it.live("creates tokens that only reach its lake", () =>
    Effect.gen(function* () {
      const saved: Saved = {};
      yield* deployed(saved);
      const rows = saved["openhawk"]?.["openhawk"];
      const lakeName = [...account.things.values()].find(({ name }) =>
        String(name).startsWith("openhawk-lake-"),
      )?.["name"];
      const resources = {
        [`com.cloudflare.edge.r2.bucket.${ACCOUNT}_default_${String(lakeName)}`]:
          "*",
      };
      const query = yield* decodeToken(rows?.["QueryToken"]);
      expect(query.props.policies).toEqual([
        {
          effect: "allow",
          permissionGroups: [
            "Workers R2 SQL Read",
            "Workers R2 Data Catalog Write",
            "Workers R2 Storage Write",
          ],
          resources,
        },
      ]);
      const sink = yield* decodeToken(rows?.["SinkToken"]);
      expect(sink.props.policies).toEqual([
        {
          effect: "allow",
          permissionGroups: [
            "Workers R2 Data Catalog Write",
            "Workers R2 Storage Bucket Item Write",
          ],
          resources,
        },
        {
          effect: "allow",
          permissionGroups: ["Workers R2 Data Catalog Read"],
          resources: { [`com.cloudflare.api.account.${ACCOUNT}`]: "*" },
        },
      ]);
    }),
  );
});

describe("an install whose deploy always fails", () => {
  for (const kind of [
    "pipelines/v1/streams",
    "pipelines/v1/sinks",
    "pipelines/v1/pipelines",
    "access/apps",
  ]) {
    it.live(`can be unlocked and removed when ${kind} are refused`, () =>
      Effect.gen(function* () {
        account.refusing.add(kind);
        const saved = {};
        expect(Exit.isFailure(yield* deployed(saved))).toBe(true);
        expect(Exit.isFailure(yield* deployed(saved))).toBe(true);
        expect(account.things.size).toBeGreaterThan(0);
        expect(Exit.isFailure(yield* destroyed(saved))).toBe(true);
        yield* removed(saved);
        expect([...account.things.keys()]).toEqual([]);
      }),
    );
  }

  it.live("says which limit of the account stops it", () =>
    Effect.gen(function* () {
      account.refusing.add("pipelines/v1/streams");
      expect(String(yield* deployed({}))).toContain(
        "reached its limit of event streams",
      );
    }),
  );
});

describe("an install with data", () => {
  it.live("can't be removed until it is unlocked", () =>
    Effect.gen(function* () {
      const saved = {};
      expect(Exit.isSuccess(yield* deployed(saved))).toBe(true);
      const things = new Map(account.things);
      expect(Exit.isFailure(yield* destroyed(saved))).toBe(true);
      expect(account.things).toEqual(things);
      yield* unlocked(saved);
      expect(Exit.isSuccess(yield* deployed(saved))).toBe(true);
      expect(Exit.isFailure(yield* destroyed(saved))).toBe(true);
      expect(account.things).toEqual(things);
      yield* removed(saved);
      expect([...account.things.keys()]).toEqual([]);
    }),
  );

  it.live("can be removed when its tables have a long history", () =>
    Effect.gen(function* () {
      const saved = {};
      expect(Exit.isSuccess(yield* deployed(saved))).toBe(true);
      for (const { name } of account.things.values()) {
        if (String(name).startsWith("openhawk-lake-")) {
          account.fullTables.set(String(name), "events_v1");
        }
      }
      expect(account.fullTables.size).toBe(1);
      yield* removed(saved);
      expect([...account.things.keys()]).toEqual([]);
    }),
  );

  it.live("can be unlocked after an update that stopped halfway", () =>
    Effect.gen(function* () {
      const saved: Saved = {};
      yield* deployed(saved);
      const rows = saved["openhawk"]?.["openhawk"] ?? {};
      const row = rows["Database"];
      if (row?.status !== "created") {
        throw new Error("The database wasn't created.");
      }
      rows["Database"] = { ...row, status: "updating", old: row };
      expect(Exit.isFailure(yield* destroyed(saved))).toBe(true);
      yield* removed(saved);
      expect([...account.things.keys()]).toEqual([]);
    }),
  );
});

describe("a first deploy that stopped before saving what it created", () => {
  for (const unsaved of [
    "Lake",
    "Catalog",
    "Events",
    "Sink",
    "Pipeline",
    "Replays",
    "Database",
    "Members",
  ]) {
    it.live(`can be repeated, unlocked and removed after ${unsaved}`, () =>
      Effect.gen(function* () {
        const saved = {};
        expect(Exit.isFailure(yield* deployed(saved, unsaved))).toBe(true);
        const left = new Set(account.things.keys());
        const theirs = addTheirs();
        expect(Exit.isSuccess(yield* deployed(saved))).toBe(true);
        for (const key of left) {
          expect(account.things.has(key), key).toBe(true);
        }
        yield* removed(saved);
        expect([...account.things.keys()]).toEqual(
          [...theirs.keys()].filter((key) => !left.has(key)),
        );
        expect(account.files.get("openhawk-replays")).toEqual(["theirs"]);
      }),
    );

    it.live(`can be removed right away after ${unsaved}`, () =>
      Effect.gen(function* () {
        const saved = {};
        expect(Exit.isFailure(yield* deployed(saved, unsaved))).toBe(true);
        yield* removed(saved);
        expect([...account.things.keys()]).toEqual([]);
      }),
    );
  }
});
