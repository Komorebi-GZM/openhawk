import { expect } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";

import * as app from "../server/testing/app.ts";
import { onEachDatabase, TestDatabase } from "../server/testing/databases.ts";
import { listed, ORG_ID, signedIn } from "../server/testing/users.ts";
import { ApiKeys } from "./api-keys.ts";

const FULL = {
  label: "laptop",
  description: null,
  scopes: ["*"],
  scopedTeams: [],
  scopedOrganizations: [],
};
const NARROW = {
  label: "narrow",
  description: null,
  scopes: ["person:read"],
  scopedTeams: [7],
  scopedOrganizations: [ORG_ID],
};

const editDuring = (sent: Readonly<Record<string, unknown>>) =>
  Effect.gen(function* () {
    const keys = yield* ApiKeys;
    const { layer } = yield* TestDatabase;
    const { id } = yield* keys.create({
      ...FULL,
      ownerId: "alice",
      ownerEmail: null,
      orgId: ORG_ID,
      orgName: null,
      secretHash: "hash",
      maskValue: "phx_...abcd",
    });
    const readThenChanged = Layer.effect(
      ApiKeys,
      Effect.map(ApiKeys, (inner) => ({
        ...inner,
        get: (...asked: Parameters<typeof inner.get>) =>
          Effect.tap(inner.get(...asked), () =>
            inner.update({ id, ownerId: "alice", ...NARROW }),
          ),
      })),
    ).pipe(Layer.provideMerge(layer));
    const { status } = yield* app.call(
      `/api/personal_api_keys/${id}/`,
      { method: "PATCH", body: JSON.stringify(sent) },
      {
        database: readThenChanged,
        user: signedIn("alice"),
        members: [listed("alice")],
      },
    );
    expect(status).toBe(200);
    return Option.getOrThrow(yield* keys.get(id, "alice"));
  });

onEachDatabase("ApiKeys edited twice at once", (it) => {
  it.effect.each([
    [{}, {}],
    [{ label: "desktop" }, { label: "desktop" }],
    [{ scopes: ["insight:read"] }, { scopes: ["insight:read"] }],
    [{ scoped_teams: [] }, { scopedTeams: [] }],
    [{ scoped_organizations: [] }, { scopedOrganizations: [] }],
  ] as const)("keep the other edit when one sends %j", ([sent, saved]) =>
    Effect.gen(function* test() {
      expect(yield* editDuring(sent)).toMatchObject({ ...NARROW, ...saved });
    }),
  );
});
