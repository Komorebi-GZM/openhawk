import { Effect } from "effect";
import { Decompress } from "fzstd";
import type { AsyncBuffer } from "hyparquet";
import { parquetHeader } from "hyparquet/src/column.js";

import { tableError } from "../../cloud/lake/iceberg.ts";
import { refused } from "./basin-page.ts";
import { read } from "./basin-snapshots.ts";

export const WINDOW_BYTES = 8 * 1024 * 1024;
const FETCH_BYTES = 2 * 1024 * 1024;
const ZSTD_BLOCK_BYTES = 128 * 1024;
const LENGTH_BYTES = 4;

interface Items {
  readonly wants: (index: number, length: number) => boolean;
  readonly take: (index: number, bytes: Uint8Array) => void;
  readonly done: () => boolean;
}

export const decode = <Value>(run: () => Value) =>
  Effect.try({ try: run, catch: tableError("Basin read failed") });

export const bytesAt = (file: AsyncBuffer, start: number, end: number) =>
  Effect.gen(function* () {
    const body = yield* read(() => Promise.resolve(file.slice(start, end)));
    return body.byteLength === end - start
      ? body
      : yield* Effect.fromResult(refused("Short Basin file"));
  });

const splitter = ({ wants, take, done }: Items) => {
  const prefix = new Uint8Array(LENGTH_BYTES);
  const view = new DataView(prefix.buffer);
  let filled = 0;
  let index = 0;
  let left = 0;
  let item: Uint8Array | undefined;
  return (block: Uint8Array) => {
    let at = 0;
    while (at < block.length && !done()) {
      if (filled < LENGTH_BYTES) {
        const part = block.subarray(at, at + LENGTH_BYTES - filled);
        prefix.set(part, filled);
        filled += part.length;
        at += part.length;
        if (filled < LENGTH_BYTES) {
          return;
        }
        left = view.getUint32(0, true);
        item = wants(index, left) ? new Uint8Array(left) : undefined;
      }
      const part = block.subarray(at, at + left);
      item?.set(part, item.length - left);
      left -= part.length;
      at += part.length;
      if (left === 0) {
        if (item) {
          take(index, item);
        }
        index += 1;
        filled = 0;
      }
    }
  };
};

export const pageAt = (file: AsyncBuffer, start: number, end: number) =>
  Effect.gen(function* () {
    const body = yield* bytesAt(
      file,
      start,
      Math.min(end, start + FETCH_BYTES),
    );
    const reader = { view: new DataView(body), offset: 0 };
    const header = yield* decode(() => parquetHeader(reader));
    const from = start + reader.offset;
    return from + header.compressed_page_size === end
      ? { header, from, to: end, body: new Uint8Array(body, reader.offset) }
      : yield* Effect.fromResult(refused("Mismatched Basin page"));
  });
export type TextPage = Effect.Success<ReturnType<typeof pageAt>>;

export const eachItem = (file: AsyncBuffer, page: TextPage, items: Items) =>
  Effect.gen(function* () {
    const inflate = new Decompress(splitter(items));
    let { from: at, body } = page;
    while (!items.done()) {
      if (body.length === 0) {
        body =
          at < page.to
            ? new Uint8Array(
                yield* bytesAt(file, at, Math.min(page.to, at + FETCH_BYTES)),
              )
            : yield* Effect.fromResult(refused("Short Basin page"));
      }
      const block = body.subarray(0, Math.min(ZSTD_BLOCK_BYTES, page.to - at));
      at += block.length;
      body = body.subarray(block.length);
      yield* decode((): void => {
        inflate.push(block, at === page.to);
      });
    }
  });

const WINDOW_ROWS = 512;
export const windowRows = (footer: {
  readonly num_rows: number | bigint;
  readonly row_groups: readonly { readonly total_byte_size: number | bigint }[];
}) => {
  const rows = Number(footer.num_rows);
  let bytes = 0;
  for (const group of footer.row_groups) {
    bytes += Number(group.total_byte_size);
  }
  if (!(rows > 0) || !Number.isFinite(bytes) || bytes <= 0) {
    return WINDOW_ROWS;
  }
  const perRow = Math.max(1, Math.ceil(bytes / rows));
  return Math.min(WINDOW_ROWS, Math.max(1, Math.floor(WINDOW_BYTES / perRow)));
};
