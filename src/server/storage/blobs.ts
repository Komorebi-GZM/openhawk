import { Context, Effect, Schema } from "effect";
import type { Option } from "effect";

export const MAX_PAGE = 1000;

export const MAX_DELETE = 1000;

export class BlobUnavailable extends Schema.TaggedError<BlobUnavailable>()(
  "BlobUnavailable",
  { cause: Schema.Defect() },
) {}

export type BlobBody = ReadableStream | Uint8Array | string;

interface BlobEntry {
  readonly key: string;
  readonly size: number;
}

export interface BlobPage {
  readonly objects: readonly BlobEntry[];
  readonly truncated: boolean;
}

interface BlobListOptions {
  readonly prefix: string;
  readonly limit: number;
  readonly startAfter?: string;
}

export interface Blobs {
  readonly put: (
    key: string,
    body: BlobBody,
  ) => Effect.Effect<void, BlobUnavailable>;
  readonly get: (
    key: string,
  ) => Effect.Effect<Option.Option<Uint8Array>, BlobUnavailable>;
  readonly size: (
    key: string,
  ) => Effect.Effect<Option.Option<number>, BlobUnavailable>;
  readonly list: (
    options: BlobListOptions,
  ) => Effect.Effect<BlobPage, BlobUnavailable>;
  readonly remove: (
    keys: readonly string[],
  ) => Effect.Effect<void, BlobUnavailable>;
}

type Charge<Failure> = <Value>(
  call: Effect.Effect<Value, BlobUnavailable>,
) => Effect.Effect<Value, Failure>;

export const BlobBudget = Context.Reference<{ remaining: number } | null>(
  "openhawk/BlobBudget",
  { defaultValue: () => null },
);

export const withBlobBudget = <Value, Failure, Requirements>(
  task: Effect.Effect<Value, Failure, Requirements>,
  calls: number,
) =>
  Effect.suspend(() =>
    Effect.provideService(task, BlobBudget, { remaining: calls }),
  );

export const charge =
  <Failure>(fail: (cause: unknown) => Failure): Charge<Failure> =>
  (call) =>
    Effect.flatMap(BlobBudget, (budget) => {
      if (budget !== null) {
        if (budget.remaining <= 0) {
          return Effect.fail(fail("Housekeeping R2 budget exhausted"));
        }
        budget.remaining -= 1;
      }
      return Effect.mapError(call, (error) => fail(error.cause));
    });

export const deleteKeys = <Failure>(
  blobs: Blobs,
  keys: readonly string[],
  call: Charge<Failure>,
): Effect.Effect<void, Failure> =>
  Effect.forEach(
    Array.from(
      { length: Math.ceil(keys.length / MAX_DELETE) },
      (_item, index) =>
        keys.slice(index * MAX_DELETE, (index + 1) * MAX_DELETE),
    ),
    (batch) => call(blobs.remove(batch)),
    { discard: true },
  );

interface Listed {
  readonly objects: readonly BlobEntry[];
  readonly complete: boolean;
}

const canDelete = (keys: number) =>
  Effect.map(
    BlobBudget,
    (budget) =>
      budget === null || budget.remaining > Math.ceil(keys / MAX_DELETE),
  );

export const listUpTo = <Failure>(
  blobs: Blobs,
  prefix: string,
  pageSize: number,
  { max, listed }: { readonly max: number; readonly listed: number },
  call: Charge<Failure>,
): Effect.Effect<Listed, Failure> =>
  Effect.gen(function* listPages() {
    const objects: BlobEntry[] = [];
    let startAfter: string | undefined;
    while (objects.length < max) {
      const limit = Math.min(pageSize, max - objects.length);
      if (!(yield* canDelete(listed + objects.length + limit))) {
        break;
      }
      const after = startAfter;
      const list = yield* call(
        blobs.list({
          prefix,
          limit,
          ...(after === undefined ? {} : { startAfter: after }),
        }),
      );
      objects.push(...list.objects);
      startAfter = list.objects.at(-1)?.key;
      if (!list.truncated || startAfter === undefined) {
        return { objects, complete: true };
      }
    }
    return { objects, complete: false };
  });
