import type { Node } from "./ast-walk.ts";
import { children } from "./ast-walk.ts";
import type { Expr } from "./ast.ts";
import {
  dayOf,
  instantOfWall,
  isoMicros,
  MICROS,
  parseWall,
  wallAt,
} from "./compile/timezone.ts";
import { parse } from "./parser.ts";

const RELATIVE_DAYS = /^-(?<days>\d+)d$/u;

export interface QueryFilters {
  readonly dateRange?: { readonly date_from?: string | null } | null;
}

const timestamp: Expr = { kind: "field", chain: ["timestamp"] };

const dayStart = (zone: string, wall: bigint): Expr => {
  const midnight = parseWall(`${dayOf(wall)}T00:00:00Z`) ?? wall;
  const first = wallAt(zone, instantOfWall(zone, midnight));
  return {
    kind: "call",
    name: "toDateTime",
    args: [
      {
        kind: "constant",
        value: isoMicros(first).slice(0, 19).replace("T", " "),
      },
    ],
    distinct: false,
  };
};

export const filtersPlaceholder = (
  filters: QueryFilters | null | undefined,
  { now, timezone }: { readonly now: string; readonly timezone: string },
): Expr => {
  const days = RELATIVE_DAYS.exec(filters?.dateRange?.date_from ?? "")
    ?.groups?.["days"];
  if (days === undefined) {
    return { kind: "constant", value: true };
  }
  const today = wallAt(timezone, parseWall(now) ?? 0n);
  return {
    kind: "logical",
    op: "and",
    exprs: [
      {
        kind: "binary",
        op: ">=",
        left: timestamp,
        right: dayStart(timezone, today - BigInt(days) * MICROS.day),
      },
      {
        kind: "binary",
        op: "<",
        left: timestamp,
        right: dayStart(timezone, today + MICROS.day),
      },
    ],
  };
};

export const hasFiltersPlaceholder = (text: string): boolean => {
  const stack: Node[] = [parse(text)];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.kind === "placeholder" && node.chain[0] === "filters") {
      return true;
    }
    stack.push(...children(node));
  }
  return false;
};
