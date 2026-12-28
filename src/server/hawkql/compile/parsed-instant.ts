import { parseWall } from "./timezone.ts";

const INSTANT =
  /^(?<day>\d{4}-\d{2}-\d{2})(?:[T ](?<whole>\d{2}:\d{2}:\d{2})(?:\.(?<fraction>\d{1,9}))?(?<zone>Z|[+-]\d{2}:\d{2})?)?$/u;
export const LAST_MS = Date.parse("9999-12-30T00:00:00.000Z");
export const FIRST_MS = Date.parse("0001-01-02T00:00:00.000Z");

const offsetMs = (zone: string | undefined): number | undefined => {
  if (zone === undefined || zone === "Z") {
    return 0;
  }
  const hours = Number(zone.slice(1, 3));
  const minutes = Number(zone.slice(4, 6));
  if (hours > 23 || minutes > 59) {
    return undefined;
  }
  return (zone.startsWith("-") ? -1 : 1) * (hours * 60 + minutes) * 60_000;
};

export const parsedInstant = (text: string): number | undefined => {
  const parts = INSTANT.exec(text)?.groups;
  const day = parts?.["day"];
  if (day === undefined) {
    return undefined;
  }
  const whole = parts?.["whole"] ?? "00:00:00";
  const fraction = parts?.["fraction"] ?? "";
  const offset = offsetMs(parts?.["zone"]);
  const wall = Date.parse(
    `${day}T${whole}.${fraction.padEnd(3, "0").slice(0, 3)}Z`,
  );
  const ms = offset === undefined ? Number.NaN : wall - offset;
  return Number.isFinite(ms) &&
    ms >= FIRST_MS &&
    ms <= LAST_MS &&
    new Date(wall).toISOString().slice(0, 19) === `${day}T${whole}`
    ? ms
    : undefined;
};

const ZONED =
  /^(?<wall>.+:\d{2}:\d{2}(?:\.\d{1,6})?)(?:(?<=\.\d{6})0{1,3})?(?<zone>Z|[+-]\d{2}:\d{2})$/u;

export const zonedInstant = (text: string): bigint | undefined => {
  const parts = ZONED.exec(text)?.groups;
  const wall = parseWall(parts?.["wall"] ?? "");
  const offset = offsetMs(parts?.["zone"]);
  if (wall === undefined || offset === undefined) {
    return undefined;
  }
  const at = wall - BigInt(offset) * 1000n;
  return at >= BigInt(FIRST_MS) * 1000n && at <= BigInt(LAST_MS) * 1000n
    ? at
    : undefined;
};
