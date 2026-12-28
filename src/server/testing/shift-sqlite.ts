import { utc6 } from "./identity-build-sql.ts";

export type SqlValue = string | number | bigint | Uint8Array | null;

export const UNIT_MS: Readonly<Record<string, number>> = {
  seconds: 1000,
  minutes: 60_000,
  hours: 3_600_000,
  days: 86_400_000,
};

const DAY_MS = 86_400_000;
const MONTHS: Readonly<Record<string, number>> = { months: 1, years: 12 };

const shown = (date: Date, text: string): string =>
  text.length === "2026-12-15".length
    ? date.toISOString().slice(0, text.length)
    : date.toISOString().replace("Z", `${(utc6(text) ?? "").slice(23, 26)}Z`);

const addMonths = (text: string, count: number) => {
  const date = new Date(text);
  const month = date.getUTCMonth() + count;
  const last = new Date(Date.UTC(date.getUTCFullYear(), month + 1, 0));
  date.setUTCFullYear(
    last.getUTCFullYear(),
    last.getUTCMonth(),
    Math.min(date.getUTCDate(), last.getUTCDate()),
  );
  return shown(date, text);
};

export const shifted = (value: SqlValue, count: SqlValue, unit: SqlValue) => {
  if (value === null) {
    return null;
  }
  const text = String(value);
  const months = MONTHS[String(unit)];
  if (months !== undefined) {
    return addMonths(text, Number(count) * months);
  }
  const change = Number(count) * (UNIT_MS[String(unit)] ?? Number.NaN);
  const wholeDays = text.length === "2026-12-15".length;
  const step = wholeDays ? Math.trunc(change / DAY_MS) * DAY_MS : change;
  return shown(new Date(new Date(text).getTime() + step), text);
};
