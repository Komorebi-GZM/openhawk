import { zstdCompressSync } from "node:zlib";

import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect } from "effect";
import { parquetReadObjects } from "hyparquet";
import { parquetWriteBuffer } from "hyparquet-writer";

import { adminLayer } from "../testing/admin-database.ts";
import type { localIdentityCatalog } from "../testing/identity-build.ts";
import {
  ANY,
  collect,
  compact,
  matchesOracle,
  reset,
  rowsOfBuild,
  setup,
  withCatalog,
} from "../testing/identity-publisher-db.ts";

beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

const FOOTER_TAIL = 8;
const mergeByCloudflare = async (
  { files }: ReturnType<typeof localIdentityCatalog>,
  path: string,
) => {
  const written = files.get(path) ?? new Uint8Array();
  const rows: Record<string, unknown>[] = await parquetReadObjects({
    file: written.buffer,
  });
  const merged = new Uint8Array(
    parquetWriteBuffer({
      columnData: [
        {
          name: "project_id",
          type: "INT64",
          data: rows.map((row) => row["project_id"]),
        },
        {
          name: "build_id",
          type: "STRING",
          data: rows.map((row) => row["build_id"]),
        },
      ],
      codec: "ZSTD",
      compressors: { ZSTD: (input) => new Uint8Array(zstdCompressSync(input)) },
    }),
  );
  const footer =
    merged.length -
    FOOTER_TAIL -
    new DataView(merged.buffer).getUint32(merged.length - FOOTER_TAIL, true);
  const sameSize = new Uint8Array(written.length);
  sameSize.set(merged.subarray(0, footer));
  sameSize.set(
    merged.subarray(footer),
    sameSize.length - (merged.length - footer),
  );
  files.set(path, sameSize);
};

layer(adminLayer, { excludeTestServices: true })(
  "identity publisher: merged files",
  (it) => {
    it.effect(
      "collects a build from a file Cloudflare has merged",
      () =>
        withCatalog((catalog, writer) =>
          Effect.gen(function* test() {
            const old = yield* setup(writer);
            const paths = [...catalog.files.keys()].filter((key) =>
              key.endsWith(".parquet"),
            );
            expect(paths.length).toBeGreaterThan(0);
            yield* Effect.promise(() =>
              Promise.all(
                paths.map((path) => mergeByCloudflare(catalog, path)),
              ),
            );
            expect((yield* compact(writer, { soft: ANY })).kind).toBe(
              "promoted",
            );
            const gc = yield* collect(writer);
            expect(gc.keys).toEqual([`1/${old?.build?.id ?? ""}`]);
            expect(gc.files).toBe(paths.length);
            expect(rowsOfBuild(old?.build?.id)).toBe(0);
            yield* matchesOracle;
          }),
        ),
      120_000,
    );
  },
);
