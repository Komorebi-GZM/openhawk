import { ByteWriter } from "hyparquet-writer";

const NAME = "avro.schema";
const DAY = /(?<field>"name":"__ingest_ts_day"[^}]*?"type":\["null",)"int"\]/u;
const DATE = '$<field>{"type":"int","logicalType":"date"}]';

const lengthAt = (bytes: Uint8Array, start: number) => {
  let at = start;
  let value = 0;
  let shift = 0;
  let byte = 0;
  do {
    byte = bytes[at] ?? 0;
    value += (byte % 128) * 2 ** shift;
    shift += 7;
    at += 1;
  } while (byte >= 128);
  return { length: value / 2, from: at };
};

export const withDateDays = (manifest: Uint8Array) => {
  const name = Buffer.from(manifest).indexOf(NAME);
  if (name === -1) {
    return manifest;
  }
  const lengthFrom = name + NAME.length;
  const { length, from } = lengthAt(manifest, lengthFrom);
  const schema = new TextDecoder().decode(
    manifest.subarray(from, from + length),
  );
  const dated = new TextEncoder().encode(schema.replace(DAY, DATE));
  const writer = new ByteWriter();
  writer.appendBytes(manifest.subarray(0, lengthFrom));
  writer.appendVarInt(dated.length * 2);
  writer.appendBytes(dated);
  writer.appendBytes(manifest.subarray(from + length));
  return writer.getBytes();
};
