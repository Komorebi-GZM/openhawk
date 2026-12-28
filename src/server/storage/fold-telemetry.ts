import { Effect, Tracer } from "effect";
import { Statement } from "effect/sql";
import type { AsyncBuffer } from "hyparquet";

import type { FoldProbe } from "./basin-page.ts";
import type { LakeTable } from "./event-tables.ts";

export interface FoldTickReport {
  status: string;
  elapsed_ms: number;
  statements: number;
  statement_ms: number;
  statement_ms_max: number;
  statement_ms_mean: number;
  commits: number;
  commit_ms: number;
  commit_ms_max: number;
  cas_lost: number;
  first_statement_ms: number | null;
  pool_wait_ms: number;
  r2_reads: number;
  r2_bytes: number;
  r2_ms: number;
  windows: number;
  window_ms: number;
  rows: number;
  pages: number;
  rejected: number;
  fold_page?: FoldPageReport;
}

interface FoldPageReport {
  function: "openhawk_fold_page";
  calls: number;
  pages: number;
  cas_lost: number;
  failed: number;
  errors: Record<string, number>;
  input_kb_max: number;
  input_kb_total: number;
}

const tenth = (value: number) => Math.round(value * 10) / 10;

export class FoldPageStats {
  public calls = 0;
  public pages = 0;
  public casLost = 0;
  public failures = 0;
  public readonly errors: Record<string, number> = {};
  public inputBytesMax = 0;
  public inputBytesTotal = 0;
  public call(inputLength: number) {
    this.calls++;
    this.inputBytesMax = Math.max(this.inputBytesMax, inputLength);
    this.inputBytesTotal += inputLength;
  }
  public result(moved: boolean) {
    if (moved) {
      this.pages++;
    } else {
      this.casLost++;
    }
  }
  public failed(state: string) {
    this.failures++;
    this.errors[state] = (this.errors[state] ?? 0) + 1;
  }
  public report(): FoldPageReport {
    return {
      function: "openhawk_fold_page",
      calls: this.calls,
      pages: this.pages,
      cas_lost: this.casLost,
      failed: this.failures,
      errors: { ...this.errors },
      input_kb_max: tenth(this.inputBytesMax / 1024),
      input_kb_total: tenth(this.inputBytesTotal / 1024),
    };
  }
}

export class FoldTelemetry implements FoldProbe {
  public readonly started = Date.now();
  public statements = 0;
  public statementMs = 0;
  public statementMax = 0;
  public commits = 0;
  public commitMs = 0;
  public commitMax = 0;
  public casLost = 0;
  public firstStatement: number | null = null;
  public poolWait = 0;
  public r2Reads = 0;
  public r2Bytes = 0;
  public r2Ms = 0;
  public windows = 0;
  public windowMs = 0;
  public rows = 0;
  public pages = 0;
  public rejected = 0;
  public status = "running";
  public foldPage: FoldPageStats | undefined;
  public read(bytes: number, ms: number) {
    this.r2Reads++;
    this.r2Bytes += bytes;
    this.r2Ms += ms;
  }
  public window(_rows: number, ms: number) {
    this.windows++;
    this.windowMs += ms;
  }
  public commit({
    page,
    committed,
    commitStartMs,
    committedMs,
  }: Parameters<FoldProbe["commit"]>[0]) {
    if (!committed) {
      this.casLost++;
      return;
    }
    const ms = committedMs - commitStartMs;
    this.commits++;
    this.commitMs += ms;
    this.commitMax = Math.max(this.commitMax, ms);
    this.pages++;
    this.rows += page.rows.length;
    this.rejected += page.rejected?.offsets.length ?? 0;
  }
  public statement(ms: number, wait: number) {
    this.statements++;
    this.statementMs += ms;
    this.statementMax = Math.max(this.statementMax, ms);
    this.poolWait += wait;
    this.firstStatement ??= ms;
  }
  public report(status = this.status): FoldTickReport {
    return {
      status,
      elapsed_ms: Date.now() - this.started,
      statements: this.statements,
      statement_ms: tenth(this.statementMs),
      statement_ms_max: tenth(this.statementMax),
      statement_ms_mean: this.statements
        ? tenth(this.statementMs / this.statements)
        : 0,
      commits: this.commits,
      commit_ms: tenth(this.commitMs),
      commit_ms_max: tenth(this.commitMax),
      cas_lost: this.casLost,
      first_statement_ms:
        this.firstStatement === null ? null : tenth(this.firstStatement),
      pool_wait_ms: tenth(this.poolWait),
      r2_reads: this.r2Reads,
      r2_bytes: this.r2Bytes,
      r2_ms: tenth(this.r2Ms),
      windows: this.windows,
      window_ms: tenth(this.windowMs),
      rows: this.rows,
      pages: this.pages,
      rejected: this.rejected,
      ...(this.foldPage ? { fold_page: this.foldPage.report() } : {}),
    };
  }
}

const observedSpan = (
  span: Tracer.Span,
  report: (ms: number, wait: number) => void,
  startTime: bigint,
): Tracer.Span => {
  let sql = false;
  let wait = 0;
  return {
    _tag: "Span",
    get name() {
      return span.name;
    },
    get spanId() {
      return span.spanId;
    },
    get traceId() {
      return span.traceId;
    },
    get parent() {
      return span.parent;
    },
    get annotations() {
      return span.annotations;
    },
    get status() {
      return span.status;
    },
    get attributes() {
      return span.attributes;
    },
    get links() {
      return span.links;
    },
    get sampled() {
      return span.sampled;
    },
    get kind() {
      return span.kind;
    },
    attribute: (key, value) => {
      if (key === "db.system.name") {
        sql = true;
      } else if (key === "db.client.connection.wait_time_ms") {
        wait = typeof value === "number" ? value : 0;
      }
      span.attribute(key, value);
    },
    end: (endTime, exit) => {
      if (sql) {
        report(Number(endTime - startTime) / 1e6, wait);
      }
      span.end(endTime, exit);
    },
    event: (name, eventTime, attributes) => {
      span.event(name, eventTime, attributes);
    },
    addLinks: (links) => {
      span.addLinks(links);
    },
  };
};

const observing = (
  base: Tracer.Tracer,
  telemetry: FoldTelemetry,
): Tracer.Tracer =>
  Tracer.make({
    ...(base.context ? { context: base.context } : {}),
    span(options) {
      const span = base.span(options);
      if (options.kind !== "client") {
        return span;
      }
      return observedSpan(
        span,
        (ms, wait) => {
          telemetry.statement(ms, wait);
        },
        options.startTime,
      );
    },
  });

export const observeSql = <Value, Failure, Services>(
  telemetry: FoldTelemetry,
  effect: Effect.Effect<Value, Failure, Services>,
) =>
  Effect.flatMap(Effect.tracer, (base) =>
    effect.pipe(
      Effect.withTracer(observing(base, telemetry)),
      Effect.provideService(Statement.SpanPropagationEnabled, true),
    ),
  );

const measuredBuffer = (file: AsyncBuffer, probe: FoldProbe): AsyncBuffer => ({
  byteLength: file.byteLength,
  slice: (start, end) => {
    const at = Date.now();
    return Promise.resolve(file.slice(start, end)).then((body) => {
      probe.read(body.byteLength, Date.now() - at);
      return body;
    });
  },
});
export const measuredResolver = (
  resolver: LakeTable["resolver"],
  probe: FoldProbe | undefined,
): LakeTable["resolver"] =>
  probe === undefined
    ? resolver
    : {
        reader: (path, byteLength) => {
          const file = resolver.reader(path, byteLength);
          return file instanceof Promise
            ? file.then((value) => measuredBuffer(value, probe))
            : measuredBuffer(file, probe);
        },
      };
