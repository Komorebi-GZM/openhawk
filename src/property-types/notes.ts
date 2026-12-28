import type { PropertyType } from "./property-types.ts";

export const MOST_PROPERTY_TYPES = 100_000;

export type PropertyTypeNote = readonly [name: string, type: PropertyType];
