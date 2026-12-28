import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import {
  callIssues,
  exception,
  issueId,
  resetIssues,
  sinkLayer,
  write,
} from "../testing/issues.ts";

const severityOf = Effect.gen(function* severityOf() {
  const id = yield* issueId;
  return (yield* callIssues(`/${id}/`)).body;
});

beforeEach(() => resetIssues);

layer(Layer.mergeAll(sinkLayer, adminLayer, testApp), {
  excludeTestServices: true,
})("a new issue's severity", (it) => {
  it.effect("comes from the event that opened the issue", () =>
    Effect.gen(function* test() {
      yield* write([
        exception(
          "unhandled",
          { $exception_level: "error" },
          {
            mechanism: { handled: false },
          },
        ),
        exception("unhandled", { $exception_level: "info" }),
      ]);
      expect(yield* severityOf).toMatchObject({ severity: "high" });
      yield* write([exception("plain")]);
      expect(yield* severityOf).toMatchObject({ severity: null });
      yield* write([
        exception("plain", { $exception_level: "fatal" }),
        exception("warned", { $exception_level: "warning" }),
      ]);
      expect(yield* severityOf).toMatchObject({ severity: "medium" });
      yield* write([
        exception("chosen", {
          $issue_severity: "LOW",
          $exception_level: "fatal",
        }),
      ]);
      expect(yield* severityOf).toMatchObject({ severity: "low" });
    }),
  );

  it.effect("stays as a person set it when more exceptions arrive", () =>
    Effect.gen(function* test() {
      yield* write([exception("load", { $exception_level: "warning" })]);
      const id = yield* issueId;
      yield* callIssues(`/${id}/`, "PATCH", { severity: "critical" });
      yield* write([exception("load", { $exception_level: "info" })]);
      expect((yield* callIssues(`/${id}/`)).body).toMatchObject({
        severity: "critical",
      });
    }),
  );
});
