import type * as Cloudflare from "@alchemy.run/cloudflare";
import {
  Credentials,
  formatHeaders,
} from "@distilled.cloud/cloudflare/Credentials";
import {
  Delete as deleteCatalog,
  getR2DataCatalog,
  listNamespaceTables,
  listNamespaces,
} from "@distilled.cloud/cloudflare/r2-data-catalog";
import * as Alchemy from "alchemy";
import * as Provider from "alchemy/Provider";
import { Effect } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

interface CatalogRef {
  readonly accountId: string;
  readonly bucketName: string;
}

export type LakeMetadata = Alchemy.Resource<
  "OpenHawk.LakeMetadata",
  CatalogRef,
  CatalogRef,
  never,
  Cloudflare.Providers
>;

export const LakeMetadata = Alchemy.Resource<LakeMetadata>(
  "OpenHawk.LakeMetadata",
);

const found = (lake: CatalogRef) =>
  getR2DataCatalog(lake).pipe(
    Effect.catchTag(["WarehouseNotFound", "NoSuchBucket"], () =>
      Effect.succeed(null),
    ),
  );

const tablesOf = Effect.fn("tablesOf")(
  function* tablesOf(lake: CatalogRef) {
    const { namespaces } = yield* listNamespaces(lake);
    const listed = yield* Effect.forEach(namespaces, (namespace) =>
      listNamespaceTables({ ...lake, namespace: namespace.join("\u001F") }),
    );
    return listed.flatMap(({ identifiers }) => identifiers);
  },
  Effect.catchTag("WarehouseInactive", () => Effect.succeed([])),
);

const dropTables = Effect.fn("dropTables")(function* dropTables(
  lake: CatalogRef,
  catalog: { readonly id: string; readonly catalogUri: string },
) {
  const headers = formatHeaders(yield* yield* Credentials);
  for (const { namespace, name } of yield* tablesOf(lake)) {
    const path = `namespaces/${encodeURIComponent(namespace.join("\u001F"))}/tables/${encodeURIComponent(name)}`;
    yield* HttpClient.execute(
      HttpClientRequest.delete(
        `${catalog.catalogUri}/v1/${catalog.id}/${path}`,
        { headers },
      ),
    ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
  }
}, Effect.provide(FetchHttpClient.layer));

export const lakeMetadataProvider = Provider.succeed(LakeMetadata, {
  read: ({ output }) => Effect.succeed(output),
  reconcile: ({ news: { accountId, bucketName } }) =>
    Effect.succeed({ accountId, bucketName }),
  delete: Effect.fn("deleteLakeMetadata")(function* ({ output }) {
    const catalog = yield* found(output);
    if (catalog === null) {
      return;
    }
    const { id, catalogUri } = catalog;
    if (typeof catalogUri === "string") {
      yield* dropTables(output, { id, catalogUri });
    }
    yield* deleteCatalog({ ...output, force: true });
  }),
});
