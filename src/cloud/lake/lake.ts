import { Data, Option } from "effect";

export {
  EVENTS_RELATION,
  LAKE_EVENTS,
  LAKE_NAMESPACE,
  LAKE_TABLE,
} from "./events-table.ts";

interface CatalogAddress {
  readonly accountId: string;
  readonly bucket: string;
  readonly warehouse: string;
  readonly catalogUri: string;
  readonly sqlUrl: string;
}

export interface LakeBucket {
  get: (
    key: string,
    options: { range: { offset: number; length: number } },
  ) => Promise<{ arrayBuffer: () => Promise<ArrayBuffer> } | null>;
  head: (key: string) => Promise<{ size: number } | null>;
}

export interface LakeResources {
  readonly bucket: LakeBucket;
  readonly catalog: CatalogAddress;
  readonly token: string;
}

export type LakeSetup = Data.TaggedEnum<{
  NotSetUp: object;
  PartlySetUp: { readonly missing: readonly string[] };
  Ready: { readonly resources: LakeResources };
}>;

export const LakeSetup = Data.taggedEnum<LakeSetup>();

const nonEmpty = (value: string | undefined): value is string =>
  value !== undefined && value !== "";

export interface LakeEnv {
  readonly LAKE?: LakeBucket | undefined;
  readonly LAKE_CATALOG?: Partial<CatalogAddress> | undefined;
}

const CATALOG_SETTINGS = [
  "accountId",
  "bucket",
  "warehouse",
  "catalogUri",
  "sqlUrl",
] as const;

const catalogOf = (
  value: Partial<CatalogAddress> | undefined,
): Option.Option<CatalogAddress> => {
  if (value === undefined) {
    return Option.none();
  }
  const { accountId, bucket, warehouse, catalogUri, sqlUrl } = value;
  return nonEmpty(accountId) &&
    nonEmpty(bucket) &&
    nonEmpty(warehouse) &&
    nonEmpty(catalogUri) &&
    nonEmpty(sqlUrl)
    ? Option.some({ accountId, bucket, warehouse, catalogUri, sqlUrl })
    : Option.none();
};

const missingCatalog = (value: Partial<CatalogAddress> | undefined) =>
  value === undefined
    ? ["LAKE_CATALOG"]
    : CATALOG_SETTINGS.filter((name) => !nonEmpty(value[name])).map(
        (name) => `LAKE_CATALOG.${name}`,
      );

export const lakeSetup = (
  { LAKE: bucket, LAKE_CATALOG: settings }: LakeEnv,
  token: unknown,
): LakeSetup => {
  const catalog = catalogOf(settings);
  const hasToken = typeof token === "string" && token.trim() !== "";
  if (bucket !== undefined && Option.isSome(catalog) && hasToken) {
    return LakeSetup.Ready({
      resources: { bucket, catalog: catalog.value, token },
    });
  }
  return settings === undefined && !hasToken
    ? LakeSetup.NotSetUp()
    : LakeSetup.PartlySetUp({
        missing: [
          ...(bucket === undefined ? ["LAKE"] : []),
          ...missingCatalog(settings),
          ...(hasToken ? [] : ["BASIN_TOKEN"]),
        ],
      });
};

export const readyLake = (setup: LakeSetup): Option.Option<LakeResources> =>
  LakeSetup.$is("Ready")(setup) ? Option.some(setup.resources) : Option.none();
