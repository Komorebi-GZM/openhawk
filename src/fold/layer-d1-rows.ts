import { Predicate, Schema } from "effect";

import type { Props as Properties } from "./page.ts";

const Text = Schema.NullOr(Schema.String);
const Count = Schema.NullOr(Schema.Finite);
const Props = Schema.NullOr(
  Schema.declare((value): value is Properties => Predicate.isObject(value)),
);

export const StateRow = Schema.Tuple([Text, Text, Schema.Array(Schema.Finite)]);
export const WindowRow = Schema.Tuple([Schema.Finite]);
export const ProjectRow = Schema.Tuple([
  Schema.Finite,
  Schema.Finite,
  Text,
  Count,
  Count,
  Text,
  Text,
]);
export const AliasRow = Schema.Tuple([
  Schema.Finite,
  Schema.String,
  Text,
  Schema.Finite,
  Text,
  Text,
  Text,
  Count,
]);
export const MappingRow = Schema.Tuple([
  Schema.Finite,
  Schema.Finite,
  Schema.String,
  Schema.String,
]);
export const SessionRow = Schema.Tuple([
  Schema.Finite,
  Schema.String,
  Text,
  Text,
  Text,
  Count,
  Count,
  Text,
  Text,
  Count,
]);
export const ReceiptRow = Schema.Tuple([
  Schema.Finite,
  Schema.String,
  Schema.String,
  Schema.Finite,
  Schema.String,
]);
export const HiddenRow = Schema.Tuple([
  Schema.Finite,
  Schema.String,
  Schema.String,
  Schema.String,
]);
export const PersonRow = Schema.Tuple([
  Schema.Finite,
  Schema.String,
  Props,
  Schema.String,
  Schema.Finite,
  Text,
  Schema.String,
  Schema.Finite,
]);
export const IdCountRow = Schema.Tuple([
  Schema.Finite,
  Schema.String,
  Schema.Finite,
]);
export const GroupRow = Schema.Tuple([
  Schema.Finite,
  Schema.Finite,
  Schema.String,
  Props,
  Schema.String,
]);
export const CountedRow = Schema.Tuple([
  Schema.Finite,
  Schema.String,
  Schema.String,
]);
