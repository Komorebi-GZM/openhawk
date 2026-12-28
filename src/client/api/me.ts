import { Duration } from "effect";

import { api, query } from "./atoms.ts";

export const MEMBER_LEVEL = 1;

export const meAtom = query(
  api((client) => client.account.getCurrentUser()),
  { fresh: Duration.infinity },
);
