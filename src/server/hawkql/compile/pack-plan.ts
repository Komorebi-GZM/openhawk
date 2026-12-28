import type { Ty } from "./types.ts";

export const PACK_BUCKETS = 256;
export const NULL_FIELD = "~";
export const FIELD_SEPARATOR = ":";
export const ELEMENT_SEPARATOR = ",";
export const LIST_MARKS = ["\u{E000}", "\u{E001}"] as const;

export type PackBase =
  | "string"
  | "integer"
  | "float"
  | "boolean"
  | "datetime"
  | "date"
  | "array";

export const PACKED_TIMES: Readonly<Partial<Record<PackBase, string>>> = {
  datetime: "%Y-%m-%dT%H:%M:%S%.6fZ",
  date: "%Y-%m-%d",
};

interface PackColumn {
  readonly label: string | undefined;
  readonly printed?: string | undefined;
  readonly base: PackBase;
  readonly ty: Ty;
}

export interface PackSort {
  readonly index: number;
  readonly direction: "asc" | "desc";
  readonly nulls: "first" | "last";
}

export interface PackPlan {
  readonly columns: readonly PackColumn[];
  readonly order: readonly PackSort[];
  readonly limit: number;
  readonly offset: number;
  readonly probe: boolean;
}
