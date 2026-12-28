import { Effect, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { Base64Url } from "effect/encoding";
import type { HttpServerRequest } from "effect/http";

import type {
  ExistingSet,
  FinishedUpload,
  IssuedUpload,
  StoredSet,
  UploadPlan,
} from "../../symbol-sets/symbol-sets.ts";
import { SymbolSets } from "../../symbol-sets/symbol-sets.ts";
import { isUuid } from "../lib/ids.ts";
import { SymbolStore, takesHash, uploadKey } from "../storage/symbol-store.ts";
import { hashSecret } from "./auth.ts";
import { bodyDecoder, saying } from "./decoding.ts";
import type { ProjectCaller } from "./envelope.ts";
import type { ApiError } from "./errors.ts";
import { validationError } from "./errors.ts";
import { readJson } from "./json-body.ts";
import type { Bulk, Upload } from "./symbol-set-rules.ts";
import {
  bindsRelease,
  ContentHash,
  needsUpload,
  parseBulk,
  validate,
  withinRequestLimit,
} from "./symbol-set-rules.ts";

const UPLOAD_URL_TTL_SECONDS = 3600;
const TOKEN_BYTES = 32;

interface BodyRequest {
  readonly request: HttpServerRequest.HttpServerRequest;
}

const decodeFinish = bodyDecoder(
  Schema.Struct({
    content_hashes: Schema.Record(Schema.String, ContentHash),
  }).pipe(saying("content_hashes are required")),
);

const decided = (decision: boolean | ApiError) =>
  typeof decision === "boolean"
    ? Effect.succeed(decision)
    : Effect.fail(decision);

const byRef = (sets: readonly ExistingSet[]) =>
  new Map(sets.map((set) => [set.ref, set]));

export const checkSymbolSets = (
  { request }: BodyRequest,
  { projectId }: ProjectCaller["Service"],
) =>
  Effect.gen(function* checkUploads() {
    const bulk = yield* parseBulk(request);
    yield* validate(projectId, bulk.uploads);
    const sets = yield* SymbolSets;
    const refs = bulk.uploads.map((upload) => upload.chunkId);
    yield* sets.markUsed(refs.map((ref) => ({ project_id: projectId, ref })));
    const existing = byRef(yield* sets.existing(projectId, refs));
    const needed: string[] = [];
    for (const upload of bulk.uploads) {
      const set = existing.get(upload.chunkId);
      const binds =
        set === undefined || (yield* decided(bindsRelease(set, upload)));
      const changed =
        set === undefined || (yield* decided(needsUpload(set, upload, bulk)));
      if (binds || changed) {
        needed.push(upload.chunkId);
      }
    }
    return { chunk_ids_to_upload: needed };
  });

interface Issued extends IssuedUpload {
  readonly token: string;
}

interface Started extends UploadPlan {
  readonly issued: readonly Issued[];
}

const uploadUrl = (
  request: HttpServerRequest.HttpServerRequest,
  projectId: number,
  id: string,
  token: string,
): string => {
  const url = new URL(
    `/api/projects/${projectId}/error_tracking/symbol_sets/${id}/upload`,
    request.originalUrl,
  );
  url.searchParams.set("token", token);
  return url.toString();
};

const issue = (projectId: number, upload: Upload, existing?: ExistingSet) =>
  Effect.gen(function* issueUpload() {
    const random = yield* SecureRandom.SecureRandom;
    const token = Base64Url.encode(yield* random.randomBytes(TOKEN_BYTES));
    const issued: Issued = {
      id: existing?.id ?? (yield* random.uuidV4()),
      ref: upload.chunkId,
      releaseId: upload.releaseId ?? null,
      storageKey: uploadKey(
        projectId,
        yield* random.uuidV4(),
        upload.contentHash,
      ),
      contentLength: upload.contentLength ?? null,
      tokenHash: yield* hashSecret(token),
      replacing: existing !== undefined && existing.contentHash !== null,
      token,
    };
    return issued;
  });

const planUploads = (
  projectId: number,
  bulk: Bulk,
  sets: readonly ExistingSet[],
) =>
  Effect.gen(function* startUploads() {
    const existing = byRef(sets);
    const bound: UploadPlan["bound"][number][] = [];
    const issued: Issued[] = [];
    const replaced: string[] = [];
    for (const upload of bulk.uploads) {
      const set = existing.get(upload.chunkId);
      if (set === undefined) {
        issued.push(yield* issue(projectId, upload));
        continue;
      }
      const binds = yield* decided(bindsRelease(set, upload));
      if (binds && upload.releaseId !== undefined) {
        bound.push({ id: set.id, releaseId: upload.releaseId });
      }
      if (yield* decided(needsUpload(set, upload, bulk))) {
        const unfinished =
          set.contentHash === null ? set.storageKey : set.pendingKey;
        if (unfinished !== null) {
          replaced.push(unfinished);
        }
        issued.push(yield* issue(projectId, upload, set));
      }
    }
    const started: Started = { bound, issued, replaced };
    return started;
  });

export const startSymbolSets = (
  { request }: BodyRequest,
  { projectId }: ProjectCaller["Service"],
) =>
  Effect.gen(function* startUpload() {
    const bulk = yield* parseBulk(request);
    yield* validate(projectId, bulk.uploads);
    const { plan, ids } = yield* (yield* SymbolSets).start(
      {
        projectId,
        refs: bulk.uploads.map((upload) => upload.chunkId),
        ttlSeconds: UPLOAD_URL_TTL_SECONDS,
      },
      (sets) => planUploads(projectId, bulk, sets),
    );
    const idMap = Object.fromEntries(
      plan.issued.map((entry) => {
        const id = ids.get(entry.ref) ?? entry.id;
        const url = uploadUrl(request, projectId, id, entry.token);
        return [
          entry.ref,
          {
            presigned_url: { url, fields: {} },
            presigned_put_url: url,
            symbol_set_id: id,
          },
        ];
      }),
    );
    return { id_map: idMap };
  });

const restarted = () =>
  validationError(
    "file_not_found",
    "The symbol set upload was restarted; finish the new upload.",
  );

const uploadedFile = (projectId: number, row: StoredSet, contentHash: string) =>
  Effect.gen(function* () {
    const key = row.pendingKey ?? row.storageKey;
    if (!takesHash(key, contentHash)) {
      return yield* restarted();
    }
    const size = yield* (yield* SymbolStore).size(key);
    if (Option.isNone(size)) {
      return yield* validationError(
        "file_not_found",
        "No file has been uploaded for the symbol set.",
      );
    }
    if (size.value === 0) {
      return yield* validationError(
        "file_not_found",
        "The file uploaded for the symbol set is empty.",
      );
    }
    const upload: FinishedUpload = { projectId, ...row, contentHash };
    return upload;
  });

export const finishSymbolSets = (
  { request }: BodyRequest,
  { projectId }: ProjectCaller["Service"],
) =>
  Effect.gen(function* finishUpload() {
    const { content_hashes: hashes } = yield* decodeFinish(
      yield* readJson(request),
    );
    const ids = Object.keys(hashes);
    yield* withinRequestLimit(ids.length);
    const sets = yield* SymbolSets;
    const rows = ids.every((id) => isUuid(id))
      ? yield* sets.byIds(projectId, ids)
      : [];
    const found = new Set(rows.map((row) => row.id));
    const missing = ids.filter((id) => !found.has(id)).toSorted();
    if (missing.length > 0) {
      return yield* validationError(
        "symbol_set_not_found",
        `Unknown symbol set IDs: ${missing.join(", ")}`,
      );
    }
    const uploads = yield* Effect.forEach(rows, (row) =>
      uploadedFile(projectId, row, hashes[row.id] ?? ""),
    );
    return (yield* sets.finish(uploads))
      ? { success: true }
      : yield* restarted();
  });
