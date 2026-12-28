import { Effect, Schema, Struct } from "effect";

import { SEVERITIES } from "../errors/severity.ts";
import { checkOf, field, optionalStruct, schemaOf } from "./drf-body.ts";
import { checkFields, choice, fieldError, text } from "./drf.ts";

export const STATUSES = ["active", "resolved", "suppressed"] as const;
export const RESOLVED_UNTIL = ["next_occurrence", "new_release"] as const;

const Status = Schema.Literals(STATUSES).annotate({
  description:
    "Issue status to set. Deprecated archived and pending_release values are rejected.",
});

const nullableText = text({ nullable: true, blank: true });

const ISSUE_FIELDS = {
  status: field(Status, choice(STATUSES, { shown: "python" })),
  severity: field(
    Schema.NullOr(Schema.Literals(SEVERITIES)).annotate({
      description:
        "Issue severity to set, or null to remove the assigned severity.",
    }),
    choice(SEVERITIES, { nullable: true, shown: "python" }),
  ),
  name: field(
    Schema.NullOr(Schema.String).annotate({
      description: "Optional issue display name.",
    }),
    nullableText,
  ),
  description: field(
    Schema.NullOr(Schema.String).annotate({
      description: "Optional issue description.",
    }),
    nullableText,
  ),
  resolved_until: field(
    Schema.NullOr(Schema.Literals(RESOLVED_UNTIL)).annotate({
      description:
        "What reopens the issue while it is resolved. next_occurrence reopens it on any new exception. new_release is stored and shown, but OpenHawk doesn't track the releases an issue was seen in, so it also reopens the issue on any new exception. Send it together with status resolved. When omitted or null, an issue that becomes resolved gets next_occurrence, and an issue that is already resolved keeps its value.",
    }),
    choice(RESOLVED_UNTIL, { nullable: true, shown: "python" }),
  ),
};

export const UpdateBody = optionalStruct(Struct.map(ISSUE_FIELDS, schemaOf));
export type IssueChanges = typeof UpdateBody.Type;

const decodeChanges = Schema.decodeUnknownEffect(UpdateBody);

export const issueChanges = (body: Readonly<Record<string, unknown>>) =>
  Effect.gen(function* checkIssueChanges() {
    const checked = yield* checkFields(Struct.map(ISSUE_FIELDS, checkOf), body);
    const { resolved_until: until, ...changes } = yield* decodeChanges(
      checked,
    ).pipe(Effect.orDie);
    if (until === undefined || until === null) {
      return changes;
    }
    return changes.status === "resolved"
      ? { ...changes, resolved_until: until }
      : yield* fieldError(
          "resolved_until",
          "invalid",
          "Send it together with status resolved.",
        );
  });
