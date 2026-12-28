import { Effect, Schema } from "effect";

import {
  DELETION_STATUSES,
  EventErasure,
} from "../../event-erasure/event-erasure.ts";
import { isUuid } from "../lib/ids.ts";
import { queryDecoder, textWhere } from "./decoding.ts";
import type { ProjectCaller } from "./envelope.ts";
import { countedLinks, pageOf, pageQuery, searchOf } from "./pagination.ts";
import { iso } from "./row-schemas.ts";

const PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 1000;

const decodeQuery = queryDecoder(
  Schema.Struct({
    limit: Schema.optionalKey(Schema.String),
    offset: Schema.optionalKey(Schema.String),
    status: Schema.optionalKey(
      Schema.Literals(DELETION_STATUSES).annotate({
        message: `status must be one of ${DELETION_STATUSES.join(", ")}.`,
      }),
    ),
    person_uuid: textWhere((value) => isUuid(value) || "Must be a valid UUID."),
  }),
);

export const deletionStatusAnswer = (
  _request: unknown,
  { projectId, url }: ProjectCaller["Service"],
) =>
  Effect.gen(function* () {
    const query = yield* decodeQuery(searchOf(url));
    const { limit, offset } = pageOf(
      pageQuery(query),
      PAGE_SIZE,
      MAX_PAGE_SIZE,
    );
    const filter = {
      projectId,
      status: query.status ?? "all",
      personId: query.person_uuid?.toLowerCase(),
    };
    const erasure = yield* EventErasure;
    const count = yield* erasure.countDeletions(filter);
    const rows = yield* erasure.deletions({ ...filter, limit, offset });
    return {
      count,
      ...countedLinks(url, { limit, offset, count }),
      results: rows.map(({ personId, createdAt, deleteVerifiedAt }) => ({
        person_uuid: personId,
        created_at: iso(createdAt),
        status: deleteVerifiedAt === null ? "pending" : "completed",
        delete_verified_at:
          deleteVerifiedAt === null ? null : iso(deleteVerifiedAt),
      })),
    };
  });
