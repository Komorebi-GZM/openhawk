import { Data, Predicate } from "effect";
import type { Cause } from "effect";
import type { SchemaError } from "effect/Schema";
import { isSqlError } from "effect/sql/SqlError";
import type { SqlError } from "effect/sql/SqlError";

export type QueryFailure = SqlError | SchemaError;

export type DatabaseFailure = QueryFailure | Cause.NoSuchElementError;

export class ScanUnfinished extends Data.TaggedError("ScanUnfinished") {}

export class UnreadablePattern extends Data.TaggedError("UnreadablePattern") {}

export type FilterFailure = ScanUnfinished | UnreadablePattern;

export const isUniqueViolation = (error: unknown): boolean =>
  isSqlError(error) && Predicate.isTagged(error.reason, "UniqueViolation");

export const isTakenIn = (error: unknown, column: string): boolean =>
  isSqlError(error) &&
  Predicate.isTagged(error.reason, "UniqueViolation") &&
  error.reason.constraint.includes(column);

export const isConstraintError = (error: unknown): boolean =>
  isSqlError(error) && Predicate.isTagged(error.reason, "ConstraintError");
