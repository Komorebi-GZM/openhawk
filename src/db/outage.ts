import { isSqlError } from "effect/sql/SqlError";

import { isRetryableD1, refusalD1 } from "./d1.ts";
import { isRetryablePg, refusalPg } from "./pg.ts";

export const isTransientConnection = (error: unknown): boolean =>
  isSqlError(error) && (isRetryableD1(error) || isRetryablePg(error));

export const refusalOf = (error: unknown): string | null =>
  isSqlError(error) ? (refusalD1(error) ?? refusalPg(error)) : null;
