import { Effect, Schema } from "effect";
import type { HttpServerRequest } from "effect/http";

import { Releases } from "../../releases/releases.ts";
import type { ExistingSet } from "../../symbol-sets/symbol-sets.ts";
import { MAX_SYMBOL_DATA_BYTES } from "../errors/symbol-data.ts";
import { isUuid } from "../lib/ids.ts";
import { bodyDecoder, saying } from "./decoding.ts";
import type { ApiError } from "./errors.ts";
import { invalidInput, validationError } from "./errors.ts";
import { readJson } from "./json-body.ts";
import { storageProblem } from "./stored-text.ts";

export const MAX_SYMBOL_SET_BYTES = MAX_SYMBOL_DATA_BYTES;
export const MAX_SYMBOL_SET_LABEL = `${MAX_SYMBOL_SET_BYTES / (1024 * 1024)}MB`;
const MAX_SYMBOL_SETS_PER_REQUEST = 1000;
const MAX_CHUNK_ID_LENGTH = 200;

export const ContentHash = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{1,128}$/u),
);
const SymbolSetUpload = Schema.Struct({
  chunk_id: Schema.String,
  release_id: Schema.optional(Schema.NullOr(Schema.String)),
  content_hash: Schema.optional(Schema.NullOr(ContentHash)),
  content_length: Schema.optional(Schema.NullOr(Schema.Int)),
});

const decodeBulk = bodyDecoder(
  Schema.Struct({
    symbol_sets: Schema.optional(Schema.NullOr(Schema.Array(SymbolSetUpload))),
    chunk_ids: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    release_id: Schema.optional(Schema.NullOr(Schema.String)),
    force: Schema.optional(Schema.NullOr(Schema.Boolean)),
    skip_on_conflict: Schema.optional(Schema.NullOr(Schema.Boolean)),
  }).pipe(saying("symbol_sets must be a list of symbol sets.")),
);

export interface Upload {
  readonly chunkId: string;
  readonly releaseId: string | undefined;
  readonly contentHash: string | undefined;
  readonly contentLength: number | undefined;
}

interface Conflicts {
  readonly force: boolean;
  readonly skipOnConflict: boolean;
}

export interface Bulk extends Conflicts {
  readonly uploads: readonly Upload[];
}

export const parseBulk = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* parseBulkBody() {
    const value = yield* decodeBulk(yield* readJson(request));
    const uploads: Upload[] = [
      ...(value.symbol_sets ?? []).map((set) => ({
        chunkId: set.chunk_id,
        releaseId: set.release_id ?? undefined,
        contentHash: set.content_hash ?? undefined,
        contentLength: set.content_length ?? undefined,
      })),
      ...(value.chunk_ids ?? []).map((chunkId) => ({
        chunkId,
        releaseId: value.release_id ?? undefined,
        contentHash: undefined,
        contentLength: undefined,
      })),
    ];
    const bulk: Bulk = {
      uploads,
      force: value.force ?? false,
      skipOnConflict: value.skip_on_conflict ?? false,
    };
    if (bulk.force && bulk.skipOnConflict) {
      return yield* validationError(
        "invalid_conflict_handling",
        "force and skip_on_conflict can't both be set.",
      );
    }
    return bulk;
  });

const duplicatesOf = (values: readonly string[]): string[] =>
  [
    ...new Set(
      values.filter((value, index) => values.indexOf(value) !== index),
    ),
  ].toSorted();

export const withinRequestLimit = (count: number) =>
  count > MAX_SYMBOL_SETS_PER_REQUEST
    ? invalidInput(
        `At most ${MAX_SYMBOL_SETS_PER_REQUEST} symbol sets per request.`,
      )
    : Effect.void;

export const validate = (projectId: number, uploads: readonly Upload[]) =>
  Effect.gen(function* validateUploads() {
    yield* withinRequestLimit(uploads.length);
    const refs = uploads.map((upload) => upload.chunkId);
    if (refs.some((ref) => ref === "" || ref.length > MAX_CHUNK_ID_LENGTH)) {
      return yield* validationError(
        "invalid_chunk_ids",
        `Chunk IDs must be 1 to ${MAX_CHUNK_ID_LENGTH} characters.`,
      );
    }
    const problem = storageProblem(refs);
    if (problem !== undefined) {
      return yield* validationError("invalid_chunk_ids", problem.detail);
    }
    const duplicates = duplicatesOf(refs);
    if (duplicates.length > 0) {
      return yield* validationError(
        "invalid_chunk_ids",
        `Duplicate chunk IDs provided: ${duplicates.join(", ")}`,
      );
    }
    const releaseIds = [
      ...new Set(uploads.flatMap((upload) => upload.releaseId ?? [])),
    ];
    const malformed = releaseIds.filter((id) => !isUuid(id));
    const known = new Set(
      yield* (yield* Releases).known(
        projectId,
        releaseIds.filter((id) => isUuid(id)),
      ),
    );
    const unknown = [
      ...malformed,
      ...releaseIds.filter((id) => isUuid(id) && !known.has(id)),
    ];
    if (unknown.length > 0) {
      return yield* validationError(
        "invalid_release_id",
        `Unknown release ID provided: ${unknown.join(", ")}`,
      );
    }
    const negative = uploads.filter(
      (upload) =>
        upload.contentLength !== undefined && upload.contentLength < 0,
    );
    if (negative.length > 0) {
      return yield* validationError(
        "invalid_content_length",
        `content_length must be 0 or more: ${negative.map((upload) => upload.chunkId).join(", ")}`,
      );
    }
    const oversized = uploads.filter(
      (upload) => (upload.contentLength ?? 0) > MAX_SYMBOL_SET_BYTES,
    );
    return yield* oversized.length > 0
      ? Effect.fail(
          validationError(
            "file_too_large",
            `Symbol sets larger than ${MAX_SYMBOL_SET_LABEL} cannot be uploaded: ${oversized.map((upload) => upload.chunkId).join(", ")}`,
          ),
        )
      : Effect.void;
  });

export const bindsRelease = (
  existing: ExistingSet,
  upload: Upload,
): boolean | ApiError => {
  if (upload.releaseId === undefined) {
    return false;
  }
  if (existing.releaseId === null) {
    return true;
  }
  return existing.releaseId === upload.releaseId
    ? false
    : validationError(
        "release_id_mismatch",
        `Symbol set ${existing.ref} already has a release ID`,
      );
};

export const needsUpload = (
  existing: ExistingSet,
  upload: Upload,
  conflicts: Conflicts,
): boolean | ApiError => {
  if (upload.contentHash === undefined) {
    return existing.contentHash === null
      ? true
      : validationError(
          "content_hash_required",
          `Symbol set ${existing.ref} already has content; provide a content_hash to update it.`,
        );
  }
  if (existing.contentHash === null) {
    return true;
  }
  if (existing.contentHash === upload.contentHash) {
    return false;
  }
  if (conflicts.force) {
    return true;
  }
  return conflicts.skipOnConflict
    ? false
    : validationError(
        "content_hash_mismatch",
        `Symbol set ${existing.ref} already exists with different content.`,
      );
};
