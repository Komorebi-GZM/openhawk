import {
  Context,
  Data,
  Effect,
  Exit,
  Option,
  Predicate,
  Ref,
  Schema,
  Stream,
} from "effect";
import type { HttpClientResponse } from "effect/http";
import { HttpClient, HttpClientRequest } from "effect/http";

import { storedStringLiteral } from "../../server/hawkql/literal.ts";
import type { LakeResources } from "./lake.ts";

export class LakeQueryError extends Data.TaggedError("LakeQueryError")<{
  readonly status: number;
  readonly message: string;
  readonly codes?: readonly number[];
  readonly failure?:
    | "unreachable"
    | "interrupted"
    | "not JSON"
    | "unexpected shape";
  readonly cause?: unknown;
}> {
  public get logText() {
    return [
      "R2 SQL",
      this.status,
      ...(this.codes ?? []),
      ...(this.failure === undefined ? [] : [this.failure]),
    ].join(" ");
  }
}

export class LakeResponseTooLarge extends Data.TaggedError(
  "LakeResponseTooLarge",
)<{ readonly limit: number }> {}

export const DEFAULT_LAKE_RESPONSE_BYTES = 16 * 1024 * 1024;

export const LakeResponseCap = Context.Reference<Option.Option<number>>(
  "openhawk/lake/LakeResponseCap",
  { defaultValue: () => Option.some(DEFAULT_LAKE_RESPONSE_BYTES) },
);

const SqlError = Schema.Struct({
  code: Schema.optional(Schema.Unknown),
  message: Schema.String,
});

const isRows = (value: unknown): value is LakeRows["rows"] =>
  Array.isArray(value) && value.every((row) => Predicate.isObject(row));

const SqlResponse = Schema.Struct({
  success: Schema.Boolean,
  result: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        schema: Schema.optional(
          Schema.Array(
            Schema.Struct({
              name: Schema.String,
              descriptor: Schema.optional(Schema.Unknown),
            }),
          ),
        ),
        rows: Schema.declare(isRows),
        metrics: Schema.optional(Schema.Unknown),
      }),
    ),
  ),
  errors: Schema.optional(Schema.NullOr(Schema.Array(SqlError))),
});
const decodeResponse = Schema.decodeUnknownOption(SqlResponse);

const Descriptor = Schema.Struct({
  type: Schema.Struct({ name: Schema.String }),
});
const decodeDescriptor = Schema.decodeUnknownOption(Descriptor);

const typeName = (descriptor: unknown): string => {
  if (typeof descriptor === "string") {
    return descriptor;
  }
  return Option.match(decodeDescriptor(descriptor), {
    onNone: () => "unknown",
    onSome: ({ type }) => type.name,
  });
};

const ScanMetrics = Schema.Struct({
  files_scanned: Schema.optional(Schema.Finite),
  bytes_scanned: Schema.optional(Schema.Finite),
});
const decodeScanMetrics = Schema.decodeUnknownOption(ScanMetrics);

export interface LakeScan {
  readonly filesScanned: number | undefined;
  readonly bytesScanned: number | undefined;
}

const count = (value: number | undefined): number | undefined =>
  value !== undefined && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;

const lakeScanOf = (metrics: unknown): LakeScan => {
  const decoded = Option.getOrUndefined(decodeScanMetrics(metrics));
  return {
    filesScanned: count(decoded?.files_scanned),
    bytesScanned: count(decoded?.bytes_scanned),
  };
};

interface LakeRows {
  readonly columns: readonly string[];
  readonly types: readonly string[];
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly metrics: unknown;
  readonly scan: LakeScan;
}

export type LakeJob = "identity_verify";

export interface LakeScanTotals {
  readonly queries: number;
  readonly filesScanned: number;
  readonly bytesScanned: number;
  readonly unknown: boolean;
}

const NO_SCANS: LakeScanTotals = {
  queries: 0,
  filesScanned: 0,
  bytesScanned: 0,
  unknown: false,
};

const addLakeScan = (
  totals: LakeScanTotals,
  scan: LakeScan,
): LakeScanTotals => ({
  queries: totals.queries + 1,
  filesScanned: totals.filesScanned + (scan.filesScanned ?? 0),
  bytesScanned: totals.bytesScanned + (scan.bytesScanned ?? 0),
  unknown:
    totals.unknown ||
    scan.filesScanned === undefined ||
    scan.bytesScanned === undefined,
});

const LakeScanTally = Context.Reference<Option.Option<Ref.Ref<LakeScanTotals>>>(
  "openhawk/lake/LakeScanTally",
  { defaultValue: () => Option.none() },
);

const UNKNOWN_SCAN: LakeScan = {
  filesScanned: undefined,
  bytesScanned: undefined,
};

const tallyScan = (scan: LakeScan) =>
  Effect.flatMap(LakeScanTally, (tally) =>
    Option.isNone(tally)
      ? Effect.void
      : Ref.update(tally.value, (totals) => addLakeScan(totals, scan)),
  );

export const meteredLakeJob =
  (job: LakeJob) =>
  <Value, Failure, Needs>(
    effect: Effect.Effect<Value, Failure, Needs>,
  ): Effect.Effect<Value, Failure, Needs> =>
    Effect.gen(function* metered() {
      const tally = yield* Ref.make(NO_SCANS);
      return yield* effect.pipe(
        Effect.provideService(LakeScanTally, Option.some(tally)),
        Effect.onExit((exit) =>
          Effect.flatMap(Ref.get(tally), (totals) =>
            totals.queries === 0
              ? Effect.void
              : Effect.logInfo("lake_scan").pipe(
                  Effect.annotateLogs({
                    job,
                    outcome: Exit.isSuccess(exit) ? "ok" : "failed",
                    queries: totals.queries,
                    files_scanned: totals.filesScanned,
                    bytes_scanned: totals.bytesScanned,
                    scan_unknown: totals.unknown,
                  }),
                ),
          ),
        ),
      );
    });

const messageOf = (body: typeof SqlResponse.Type, status: number): string => {
  const messages = (body.errors ?? []).map((error) => error.message);
  return messages.length > 0
    ? messages.join("; ")
    : `R2 SQL answered ${status}.`;
};

const cappedJson = (
  response: HttpClientResponse.HttpClientResponse,
  limit: number,
) =>
  Effect.gen(function* readCapped() {
    const decoder = new TextDecoder();
    let text = "";
    let size = 0;
    yield* response.stream.pipe(
      Stream.runForEach((chunk) => {
        size += chunk.byteLength;
        if (size > limit) {
          return Effect.fail(new LakeResponseTooLarge({ limit }));
        }
        text += decoder.decode(chunk, { stream: true });
        return Effect.void;
      }),
    );
    return yield* Effect.try({
      try: (): unknown => JSON.parse(text + decoder.decode()),
      catch: () =>
        new LakeQueryError({ status: 502, message: "R2 SQL sent no JSON." }),
    });
  });

const sendLakeQuery = (lake: LakeResources, query: string) =>
  Effect.gen(function* lakeQuery() {
    const response = yield* HttpClientRequest.post(lake.catalog.sqlUrl).pipe(
      HttpClientRequest.bearerToken(lake.token),
      HttpClientRequest.bodyJsonUnsafe({
        warehouse: lake.catalog.warehouse,
        query,
      }),
      HttpClient.execute,
      Effect.mapError(
        (cause) =>
          new LakeQueryError({
            status: 502,
            message: `R2 SQL couldn't be reached: ${cause.message}`,
            failure: "unreachable",
            cause: cause.reason.cause,
          }),
      ),
    );
    const ok = response.status >= 200 && response.status < 300;
    const failed = (
      message: string,
      failure: NonNullable<LakeQueryError["failure"]>,
      cause?: unknown,
    ) =>
      new LakeQueryError({
        status: ok ? 502 : response.status,
        message,
        failure,
        cause,
      });
    const withoutJson = `R2 SQL answered ${response.status} without JSON.`;
    const cap = Option.getOrElse(
      yield* LakeResponseCap,
      () => DEFAULT_LAKE_RESPONSE_BYTES,
    );
    const json = yield* cappedJson(response, cap).pipe(
      Effect.catchTags({
        HttpClientError: ({ reason }) =>
          Effect.fail(failed(withoutJson, "interrupted", reason.cause)),
        LakeQueryError: () => Effect.fail(failed(withoutJson, "not JSON")),
      }),
    );
    const body = decodeResponse(json);
    if (Option.isNone(body)) {
      return yield* failed(
        `R2 SQL answered ${response.status} in an unexpected shape.`,
        "unexpected shape",
      );
    }
    const { result } = body.value;
    if (!ok || !body.value.success || result === undefined || result === null) {
      return yield* new LakeQueryError({
        status: ok ? 502 : response.status,
        message: messageOf(body.value, response.status),
        codes: (body.value.errors ?? []).flatMap(({ code }) =>
          typeof code === "number" ? [code] : [],
        ),
      });
    }
    const columns =
      result.schema?.map((column) => column.name) ??
      Object.keys(result.rows.at(0) ?? {});
    const rows: LakeRows = {
      columns,
      types: columns.map((name) => {
        const descriptor = result.schema?.find(
          (column) => column.name === name,
        )?.descriptor;
        return typeName(descriptor);
      }),
      rows: result.rows,
      metrics: result.metrics,
      scan: lakeScanOf(result.metrics),
    };
    return rows;
  });

export const runLakeQuery = (lake: LakeResources, query: string) =>
  Effect.tap(sendLakeQuery(lake, query), (rows) => tallyScan(rows.scan)).pipe(
    Effect.tapError(() => tallyScan(UNKNOWN_SCAN)),
  );

export const sqlString = storedStringLiteral;

export const balancedOr = (terms: readonly string[]): string => {
  if (terms.length === 0) {
    return "FALSE";
  }
  if (terms.length === 1) {
    return terms[0] ?? "";
  }
  const middle = Math.ceil(terms.length / 2);
  return `(${balancedOr(terms.slice(0, middle))} OR ${balancedOr(terms.slice(middle))})`;
};
