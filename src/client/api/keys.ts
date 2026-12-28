import { Effect } from "effect";
import { Atom } from "effect/reactivity";

import type { PersonalApiKey } from "@/server/api/account-schemas";

import { action, api, query } from "./atoms.ts";

export type ApiKey = typeof PersonalApiKey.Type;

export interface KeyFields {
  readonly label: string;
  readonly scopes: readonly string[];
}

export type KeyPatch = Partial<KeyFields>;

const KEYS = ["personal-api-keys"];

export const keysAtom = query(
  api((client) => client.personalApiKeys.listPersonalApiKeys()),
  { keys: KEYS },
);

export const createKey = Atom.family((projectId: number) =>
  action(
    ({ label, scopes }: KeyFields) =>
      api((client) =>
        client.personalApiKeys.createPersonalApiKey({
          payload: {
            label,
            scopes,
            scoped_teams: [projectId],
            scoped_organizations: [],
          },
        }),
      ),
    () => KEYS,
  ),
);

export const updateKey = Atom.family((id: string) =>
  action(
    (payload: KeyPatch) =>
      api((client) =>
        client.personalApiKeys.updatePersonalApiKey({
          params: { id },
          payload,
        }),
      ),
    () => KEYS,
  ),
);

export const revokeKey = Atom.family((id: string) =>
  action<void, void>(
    () =>
      api((client) =>
        client.personalApiKeys.deletePersonalApiKey({ params: { id } }),
      ).pipe(Effect.asVoid),
    () => KEYS,
  ),
);
