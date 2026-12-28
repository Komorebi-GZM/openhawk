import { Effect } from "effect";

import { scriptedPg } from "./scripted-pg.ts";

const lookup =
  (settings: Record<string, unknown>) =>
  (sql: string, params: readonly unknown[]) => {
    if (!sql.trim().startsWith("select id::text as id")) {
      throw new Error("Unexpected project query");
    }
    return Effect.succeed([
      {
        id: "1",
        digest: params[0],
        anonymizeIps: false,
        settings,
      },
    ]);
  };
const configAuthority = (settings: Record<string, unknown>) =>
  scriptedPg(lookup(settings));
export const configDatabase = (
  path: string,
  settings: Record<string, unknown> = {},
) =>
  /^\/(?:flags|decide|array)(?:[/?]|$)/u.test(path)
    ? { database: configAuthority(settings) }
    : {};
