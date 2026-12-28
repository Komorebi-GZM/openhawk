import { expect } from "@effect/vitest";
import { Cause, Effect, Option, Schema } from "effect";

import type { DatabaseFailure } from "../db/failure.ts";
import { call, onEachDatabase } from "../server/testing/databases.ts";
import { hashedKey } from "../server/testing/keys.ts";
import { listed, ORG_ID, signedIn } from "../server/testing/users.ts";
import { ApiKeys } from "./api-keys.ts";
import type { NewKey } from "./api-keys.ts";

const key = (label: string, fields: Partial<NewKey> = {}): NewKey => ({
  label,
  description: null,
  scopes: ["person:read", "insight:write"],
  scopedTeams: [7, 9_007_199_254_740_991],
  scopedOrganizations: [`org "quoted", {braced}`],
  ownerId: "alice",
  ownerEmail: "alice@example.com",
  orgId: ORG_ID,
  orgName: "Acme",
  secretHash: `hash of ${label}`,
  maskValue: "phx_...abcd",
  ...fields,
});

const missed = <Value>(attempt: Effect.Effect<Value, DatabaseFailure>) =>
  Effect.map(Effect.flip(attempt), Cause.isNoSuchElementError);

const decodeId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));

const ask = (path: string, method: "GET" | "PATCH" | "POST", body = {}) =>
  Effect.map(
    call(
      `/api/personal_api_keys/${path}`,
      {
        method,
        ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
      },
      {
        user: signedIn("alice", "member"),
        members: [listed("alice", "member")],
      },
    ),
    (answer) => answer.body,
  );

onEachDatabase("ApiKeys", (it) => {
  it.effect("keeps the description of a key until it's cleared", () =>
    Effect.gen(function* () {
      const created = yield* ask("", "POST", {
        label: "Exports",
        description: "daily",
        scopes: ["query:read"],
        scoped_teams: [],
        scoped_organizations: [],
      });
      const path = `${decodeId(created).id}/`;
      expect(created).toMatchObject({ description: "daily" });
      yield* ask(path, "PATCH", { label: "Reports" });
      expect(yield* ask(path, "GET")).toMatchObject({
        label: "Reports",
        description: "daily",
      });
      yield* ask(path, "PATCH", { description: "weekly" });
      expect(yield* ask(path, "GET")).toMatchObject({ description: "weekly" });
      yield* ask(path, "PATCH", { description: "" });
      expect(yield* ask(path, "GET")).toMatchObject({ description: null });
    }),
  );

  it.effect("authenticates by secret hash with everything the key grants", () =>
    Effect.gen(function* () {
      const keys = yield* ApiKeys;
      const { id } = yield* keys.create(key("laptop"));
      yield* keys.create(key("other", { ownerEmail: null, orgName: null }));
      expect(yield* keys.authenticate("hash of laptop")).toEqual(
        Option.some({
          id,
          ownerId: "alice",
          ownerEmail: "alice@example.com",
          orgId: ORG_ID,
          orgName: "Acme",
          scopes: ["person:read", "insight:write"],
          scopedTeams: [7, 9_007_199_254_740_991],
          scopedOrganizations: [`org "quoted", {braced}`],
        }),
      );
      expect(yield* keys.authenticate("hash of nothing")).toEqual(
        Option.none(),
      );
    }),
  );

  it.effect(
    "records the first use of the key, and not again within an hour",
    () =>
      Effect.gen(function* () {
        const keys = yield* ApiKeys;
        const used = yield* keys.create(key("used"));
        yield* keys.create(key("idle"));
        expect(used.lastUsedAt).toBeNull();
        const uses = Effect.map(keys.list("alice"), (rows) =>
          Object.fromEntries(rows.map((row) => [row.label, row.lastUsedAt])),
        );
        yield* keys.authenticate("hash of used");
        const first = yield* uses;
        expect(first["used"]).not.toBeNull();
        expect(first["idle"]).toBeNull();
        yield* Effect.sleep("5 millis");
        yield* keys.authenticate("hash of used");
        expect(yield* uses).toEqual(first);
      }),
  );

  it.effect("lists only the owner's keys, newest first", () =>
    Effect.gen(function* () {
      const keys = yield* ApiKeys;
      for (const label of ["first", "second", "third"]) {
        yield* keys.create(key(label));
      }
      yield* keys.create(key("bob's", { ownerId: "bob" }));
      expect((yield* keys.list("alice")).map((row) => row.label)).toEqual([
        "third",
        "second",
        "first",
      ]);
    }),
  );

  it.effect("changes, rolls and removes a key only for its owner", () =>
    Effect.gen(function* () {
      const keys = yield* ApiKeys;
      const { id } = yield* keys.create(key("laptop"));
      const change = {
        label: "desktop",
        scopes: ["*"],
        scopedTeams: [],
        scopedOrganizations: [],
      };
      const roll = { secretHash: "rolled", maskValue: "phx_...wxyz" };
      const bob = { id, ownerId: "bob" };
      expect(yield* keys.get(id, "bob")).toEqual(Option.none());
      expect(yield* missed(keys.update({ ...bob, ...change }))).toBe(true);
      expect(yield* missed(keys.roll({ ...bob, ...roll }))).toBe(true);
      expect(yield* keys.count("alice")).toBe(1);
      expect(yield* keys.count("bob")).toBe(0);
      yield* keys.remove(bob);
      expect(Option.getOrThrow(yield* keys.get(id, null)).label).toBe("laptop");

      const alice = { id, ownerId: "alice" };
      expect(yield* keys.update({ ...alice, ...change })).toMatchObject(change);
      const rolled = yield* keys.roll({ ...alice, ...roll });
      expect(rolled).toMatchObject({ ...change, maskValue: "phx_...wxyz" });
      expect(rolled.lastRolledAt).not.toBeNull();
      expect(yield* keys.authenticate("hash of laptop")).toEqual(Option.none());
      expect(Option.isSome(yield* keys.authenticate("rolled"))).toBe(true);
      yield* keys.remove(alice);
      expect(yield* keys.get(id, null)).toEqual(Option.none());
    }),
  );

  it.effect("ends a key's access when its owner deletes it over the API", () =>
    Effect.gen(function* () {
      const keys = yield* ApiKeys;
      const secretHash = yield* hashedKey("phx_laptop");
      const { id } = yield* keys.create(key("laptop", { secretHash }));
      const path = `/api/personal_api_keys/${id}/`;
      const members = [listed("alice"), listed("bob")];
      const using = call(
        "/api/personal_api_keys/",
        { headers: { authorization: "Bearer phx_laptop" } },
        { members },
      );
      const remove = (user: string) =>
        call(path, { method: "DELETE" }, { user: signedIn(user), members });
      expect((yield* using).status).toBe(403);
      expect((yield* remove("bob")).status).toBe(404);
      expect((yield* using).status).toBe(403);
      expect((yield* remove("alice")).status).toBe(204);
      expect((yield* using).status).toBe(401);
    }),
  );
});
