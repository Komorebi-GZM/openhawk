import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import {
  callIssues,
  exception,
  issueId,
  query,
  resetIssues,
  sinkLayer,
  write,
} from "../testing/issues.ts";

const MISSING = "00000000-0000-4000-8000-000000000000";

const patch = (id: string, body: unknown, method: "PATCH" | "PUT" = "PATCH") =>
  callIssues(`/${id}/`, method, body);

const fields = (id: string, body: unknown, method?: "PATCH" | "PUT") =>
  Effect.map(patch(id, body, method), ({ status, body: answer }) => {
    expect(status, JSON.stringify(answer)).toBe(200);
    return answer;
  });

const fieldError = (attr: string | null, code: string, detail: string) => ({
  status: 400,
  body: { type: "validation_error", code, detail, attr },
});

const decodeResolvedAt = Schema.decodeUnknownSync(
  Schema.Struct({ resolved_at: Schema.NullOr(Schema.String) }),
);
const resolvedAt = (issue: unknown) => decodeResolvedAt(issue).resolved_at;

const newIssue = Effect.gen(function* newIssue() {
  yield* write([exception("load")]);
  return yield* issueId;
});

beforeEach(() => resetIssues);

layer(Layer.mergeAll(sinkLayer, adminLayer, testApp), {
  excludeTestServices: true,
})("updating an error tracking issue", (it) => {
  it.effect(
    "writes name, description and severity, where null clears them",
    () =>
      Effect.gen(function* test() {
        const id = yield* newIssue;
        expect(
          yield* fields(id, { name: "  Checkout  ", description: "" }),
        ).toMatchObject({ name: "Checkout", description: "" });
        expect(
          yield* fields(id, { name: null, description: null }),
        ).toMatchObject({ name: null, description: null });
        expect(
          yield* fields(id, { name: 5, description: "   " }),
        ).toMatchObject({ name: "5", description: "" });
        expect(yield* fields(id, { severity: "critical" })).toMatchObject({
          severity: "critical",
          name: "5",
        });
        expect(yield* fields(id, { severity: null }, "PUT")).toMatchObject({
          severity: null,
        });
        expect(yield* fields(id, {})).toMatchObject({
          status: "active",
          resolved_until: null,
        });
        expect(yield* fields(id, "")).toMatchObject({ status: "active" });
      }),
  );

  it.effect(
    "rejects bad fields with PostHog's errors, before looking the issue up (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/products/error_tracking/backend/presentation/views/issues.py#L229-L271)",
    () =>
      Effect.gen(function* test() {
        const id = yield* newIssue;
        const cases: readonly (readonly [unknown, unknown])[] = [
          [
            { name: true },
            fieldError("name", "invalid_input", "Not a valid string."),
          ],
          [
            { description: { text: 1 } },
            fieldError("description", "invalid_input", "Not a valid string."),
          ],
          [
            { name: "a\u0000b" },
            fieldError(
              "name",
              "null_characters_not_allowed",
              "Null characters are not allowed.",
            ),
          ],
          [
            { severity: "CRITICAL" },
            fieldError(
              "severity",
              "invalid_choice",
              '"CRITICAL" is not a valid choice.',
            ),
          ],
          [
            { severity: true },
            fieldError(
              "severity",
              "invalid_choice",
              '"True" is not a valid choice.',
            ),
          ],
          [
            { severity: ["low"] },
            fieldError(
              "severity",
              "invalid_choice",
              "\"['low']\" is not a valid choice.",
            ),
          ],
          [
            { status: null },
            fieldError("status", "null", "This field may not be null."),
          ],
          [
            { status: "archived", severity: "nope" },
            fieldError(
              "status",
              "invalid_choice",
              '"archived" is not a valid choice.',
            ),
          ],
          [
            { status: 1 },
            fieldError(
              "status",
              "invalid_choice",
              '"1" is not a valid choice.',
            ),
          ],
          [
            { resolved_until: "next_occurrence" },
            fieldError(
              "resolved_until",
              "invalid_input",
              "Send it together with status resolved.",
            ),
          ],
          [
            { status: "active", resolved_until: "new_release" },
            fieldError(
              "resolved_until",
              "invalid_input",
              "Send it together with status resolved.",
            ),
          ],
          [
            { status: "resolved", resolved_until: "" },
            fieldError(
              "resolved_until",
              "invalid_choice",
              '"" is not a valid choice.',
            ),
          ],
          [
            [],
            fieldError(
              null,
              "invalid_input",
              "Invalid data. Expected a dictionary, but got list.",
            ),
          ],
          ["null", fieldError(null, "null", "No data provided")],
        ];
        for (const [body, expected] of cases) {
          expect(yield* patch(id, body), JSON.stringify(body)).toEqual(
            expected,
          );
        }
        expect(yield* patch(MISSING, { status: "bogus" })).toMatchObject({
          status: 400,
        });
        expect(yield* patch("not-a-uuid", { status: "bogus" })).toMatchObject({
          status: 400,
        });
        expect(yield* patch(MISSING, { status: "active" })).toMatchObject({
          status: 404,
          body: { detail: "Issue not found" },
        });
        expect(yield* patch(id, "{bad")).toMatchObject({
          status: 400,
          body: { type: "invalid_request", code: "parse_error" },
        });
        expect(yield* fields(id, {})).toMatchObject({
          status: "active",
          severity: null,
          name: "TypeError",
        });
      }),
  );

  it.effect(
    "sets resolved_until on resolve, keeps it while resolved and clears it otherwise",
    () =>
      Effect.gen(function* test() {
        const id = yield* newIssue;
        const resolved = yield* fields(id, { status: "resolved" });
        expect(resolved).toMatchObject({
          status: "resolved",
          resolved_until: "next_occurrence",
        });
        const at = resolvedAt(resolved);
        expect(at).not.toBeNull();
        expect(
          yield* fields(id, {
            status: "resolved",
            resolved_until: "new_release",
          }),
        ).toMatchObject({ resolved_at: at, resolved_until: "new_release" });
        for (const body of [
          { status: "resolved" },
          { resolved_until: null },
          { status: "resolved", resolved_until: null },
          { name: "renamed" },
        ]) {
          expect(yield* fields(id, body), JSON.stringify(body)).toMatchObject({
            resolved_at: at,
            resolved_until: "new_release",
          });
        }
        expect(yield* fields(id, { status: "suppressed" })).toMatchObject({
          status: "suppressed",
          resolved_at: null,
          resolved_until: null,
        });
        const again = yield* fields(id, { status: "resolved" });
        expect(again).toMatchObject({ resolved_until: "next_occurrence" });
        expect(resolvedAt(again)).not.toBeNull();
        expect(yield* fields(id, { status: "active" }, "PUT")).toMatchObject({
          status: "active",
          resolved_at: null,
          resolved_until: null,
        });
      }),
  );

  it.effect(
    "reopens a resolved issue on a new exception in either mode, but not a suppressed one",
    () =>
      Effect.gen(function* test() {
        yield* write([exception("load")]);
        const loading = yield* issueId;
        yield* write([exception("save")]);
        const saving = yield* issueId;
        yield* write([exception("send")]);
        const sending = yield* issueId;
        expect(yield* fields(loading, { status: "resolved" })).toMatchObject({
          resolved_until: "next_occurrence",
        });
        expect(
          yield* fields(saving, {
            status: "resolved",
            resolved_until: "new_release",
          }),
        ).toMatchObject({ resolved_until: "new_release" });
        yield* fields(sending, { status: "suppressed" });
        yield* write([exception("load"), exception("save"), exception("send")]);
        for (const id of [loading, saving]) {
          expect((yield* callIssues(`/${id}/`)).body).toMatchObject({
            status: "active",
            resolved_at: null,
            resolved_until: null,
          });
        }
        expect((yield* callIssues(`/${sending}/`)).body).toMatchObject({
          status: "suppressed",
        });
        expect(yield* query("select resolved_until from error_issues")).toEqual(
          [
            { resolved_until: null },
            { resolved_until: null },
            { resolved_until: null },
          ],
        );
      }),
  );
});
