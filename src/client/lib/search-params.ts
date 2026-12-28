import { Effect, Option, Schema, SchemaTransformation } from "effect";

const NONE = undefined;

export const optionalParam = <Param extends Schema.Top>(param: Param) =>
  Schema.optional(
    Schema.UndefinedOr(param).pipe(
      Schema.catchDecoding(() => Effect.succeed(Option.some(NONE))),
    ),
  );

export const textParam = optionalParam(
  Schema.Union([Schema.String, Schema.Finite]).pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transform({
        decode: (value) => String(value),
        encode: (value) => value,
      }),
    ),
  ),
);

const NumberParam = Schema.Union([Schema.Finite, Schema.FiniteFromString]);

const PositiveInt = NumberParam.check(Schema.isInt(), Schema.isGreaterThan(0));

export const pageParam = optionalParam(PositiveInt);

export const idParam = optionalParam(PositiveInt);

export const PAGE_SIZES = [25, 50, 100] as const;
type PageSize = (typeof PAGE_SIZES)[number];
const DEFAULT_PAGE_SIZE: PageSize = 25;

export const sizeParam = optionalParam(
  NumberParam.pipe(Schema.decodeTo(Schema.Literals(PAGE_SIZES))),
);

export interface Paging {
  readonly page: number;
  readonly size: number;
  readonly offset: number;
}

export const pagingOf = (
  page: number | undefined,
  size: number = DEFAULT_PAGE_SIZE,
): Paging => {
  const at = page ?? 1;
  return { page: at, size, offset: (at - 1) * size };
};

export interface PageOf<Row> {
  readonly rows: readonly Row[];
  readonly next: string | null;
}

export const pageOrNone = (page: number): number | undefined =>
  page > 1 ? page : undefined;

export const flagParam = optionalParam(Schema.Literal(true));

export const textOrNone = (text: string): string | undefined => {
  const trimmed = text.trim();
  return trimmed === "" ? undefined : trimmed;
};
