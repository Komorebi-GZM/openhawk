import type { DatabaseSync } from "node:sqlite";

import { offsetAt } from "../hawkql/compile/timezone.ts";
import type { SqlValue } from "./shift-sqlite.ts";
import { closing } from "./sql-spans.ts";

const DAY_MS = 86_400_000;

const TIME =
  /^(?<day>\d{4}-\d\d-\d\d)(?:[T ](?<clock>\d\d:\d\d)(?<seconds>:\d\d)?(?:\.(?<fraction>\d{1,9}))?(?<offset>Z|[+-]\d\d(?::?\d\d)?)?)?$/u;

const offsetOf = (text: string) => {
  const [hours = "00", minutes = "00"] = text.slice(1).match(/\d\d/gu) ?? [];
  return text === "Z" ? "Z" : `${text.charAt(0)}${hours}:${minutes}`;
};

const stored = (ms: number, fraction: string) =>
  `${new Date(ms).toISOString().slice(0, 19)}.${fraction.padEnd(6, "0").slice(0, 6)}Z`;

const timeFrom = (value: SqlValue): string | null => {
  if (value === null) {
    return null;
  }
  const parts = TIME.exec(String(value))?.groups;
  if (parts === undefined) {
    throw new Error(`Error parsing timestamp from '${String(value)}'`);
  }
  const { day, clock = "00:00", seconds = ":00", fraction = "" } = parts;
  const ms = Date.parse(
    `${day}T${clock}${seconds}${offsetOf(parts["offset"] ?? "Z")}`,
  );
  if (new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) {
    throw new Error(`Error parsing timestamp from '${String(value)}'`);
  }
  return stored(ms, fraction);
};

const offsetMs = (zone: string, ms: number) =>
  offsetAt(zone, BigInt(ms) * 1000n) * 1000;

// R2 SQL takes the later of two repeated clock times and moves a skipped one forward.
const instantOf = (zone: string, clock: number) => {
  const before = offsetMs(zone, clock - DAY_MS);
  const after = offsetMs(zone, clock + DAY_MS);
  return (
    [after, before]
      .map((offset) => clock - offset)
      .toSorted((left, right) => right - left)
      .find((ms) => ms + offsetMs(zone, ms) === clock) ?? clock - before
  );
};

const inOtherZone = (value: SqlValue, from: SqlValue, to: SqlValue) => {
  const time = timeFrom(value);
  if (time === null) {
    return null;
  }
  const clock = Date.parse(`${time.slice(0, 19)}Z`);
  const ms = instantOf(String(from), clock);
  return stored(ms + offsetMs(String(to), ms), time.slice(20, 26));
};

const CHANGE = "to_local_time(";
const ZONES =
  /^\((?<value>.*) AT TIME ZONE (?<from>'[^']+')\) AT TIME ZONE (?<to>'[^']+')$/su;

export const changesOfZone = (sql: string): string => {
  let out = sql;
  for (let at = out.lastIndexOf(CHANGE); at >= 0;) {
    const end = closing(out, at + CHANGE.length - 1);
    out = `${out.slice(0, at)}oh_zone(${out
      .slice(at + CHANGE.length, end - 1)
      .replace(ZONES, "$<value>, $<from>, $<to>")})${out.slice(end)}`;
    at = out.lastIndexOf(CHANGE);
  }
  return out;
};

export const registerZones = (db: DatabaseSync) => {
  db.function("oh_timestamp", timeFrom);
  db.function("oh_zone", inOtherZone);
  db.function("to_timestamp_micros", { useBigIntArguments: true }, (value) => {
    const micros = value === null ? null : BigInt(value.toString());
    return micros === null
      ? null
      : stored(
          Number(micros / 1_000_000n) * 1000,
          String(micros % 1_000_000n).padStart(6, "0"),
        );
  });
};
