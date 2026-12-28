import { Effect } from "effect";
import { Digest } from "effect/crypto";

import { ApiKeys } from "../../api-keys/api-keys.ts";
import type { NewKey } from "../../api-keys/api-keys.ts";
import { hashSecret } from "../api/auth.ts";

export const hashedKey = (key: string) =>
  hashSecret(key).pipe(Effect.provide(Digest.layerWebCrypto));

export const addKey = (secret: string, fields: Partial<NewKey> = {}) =>
  Effect.gen(function* () {
    const keys = yield* ApiKeys;
    return yield* keys.create({
      label: secret,
      description: null,
      scopes: ["*"],
      scopedTeams: [],
      scopedOrganizations: [],
      ownerId: "fixture-owner",
      ownerEmail: null,
      orgId: null,
      orgName: null,
      secretHash: yield* hashedKey(secret),
      maskValue: "phx_...",
      ...fields,
    });
  });
