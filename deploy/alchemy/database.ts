import { queryDatabase } from "@distilled.cloud/cloudflare/d1";
import { Data, Effect, Redacted, Schema } from "effect";
import { restCatalogConnect, restCatalogLoadTable } from "icebird";

import { LAKE_NAMESPACE, LAKE_TABLE } from "../../config-values.gen.ts";
import { ScriptFailure } from "../../scripts/script-main.ts";
import { CURSOR_ID } from "../../src/server/storage/basin-cursor.ts";

interface Storage {
  readonly accountId: string;
  readonly databaseId: string;
  readonly catalogUri: string;
  readonly warehouse: string;
  readonly token: Redacted.Redacted;
  readonly checkedAt: number;
}

const Cursors = Schema.Array(Schema.Struct({ table: Schema.String }));

const SAVED_TABLE = `select state->>'table' as "table" from basin_cursor where id = ${CURSOR_ID}`;

const isMissing = Schema.is(Schema.Struct({ status: Schema.Literal(404) }));

class LakeUnread extends Data.TaggedError("LakeUnread")<{
  readonly cause: unknown;
}> {}

const lakeTable = ({ catalogUri, warehouse, token }: Storage) =>
  Effect.tryPromise({
    try: async () => {
      const catalog = await restCatalogConnect({
        url: catalogUri,
        warehouse,
        requestInit: {
          headers: { authorization: `Bearer ${Redacted.value(token)}` },
        },
      });
      const { metadata } = await restCatalogLoadTable(catalog, {
        namespace: LAKE_NAMESPACE,
        table: LAKE_TABLE,
      });
      return metadata["table-uuid"];
    },
    catch: (cause) => new LakeUnread({ cause }),
  }).pipe(
    Effect.catchIf(
      ({ cause }) => isMissing(cause),
      () => Effect.undefined,
    ),
    Effect.mapError(
      ({ cause }) =>
        new ScriptFailure({
          message: `Couldn't read the lake to compare it with the database: ${String(cause)}. Run the same command again.`,
        }),
    ),
  );

export const checkDatabase = Effect.fn("checkDatabase")(function* checkDatabase(
  storage: Storage,
) {
  const { accountId, databaseId } = storage;
  const { result } = yield* queryDatabase({
    accountId,
    databaseId,
    sql: SAVED_TABLE,
  });
  const [cursor] = yield* Schema.decodeUnknownEffect(Cursors)(
    result[0]?.results,
  );
  if (cursor !== undefined && cursor.table !== (yield* lakeTable(storage))) {
    return yield* new ScriptFailure({
      message:
        "The database is left from a lake that is gone. Its people and errors belong to that lake's events. Run pnpm standalone unlock and then pnpm standalone destroy to delete what is left.",
    });
  }
  return yield* Effect.void;
});
