import {
  Effect,
  Option,
  Predicate,
  Schema,
  SchemaTransformation,
} from "effect";
import { SecureRandom } from "effect/crypto";
import type { HttpServerRequest } from "effect/http";

import type { ReleaseRecord } from "../../releases/releases.ts";
import { Releases } from "../../releases/releases.ts";
import { cleanOptionalText, cleanText } from "../lib/clean-text.ts";
import { isUuid } from "../lib/ids.ts";
import { bodyDecoder, saying } from "./decoding.ts";
import type { ProjectCaller } from "./envelope.ts";
import { notFound, validationError } from "./errors.ts";
import { readJson } from "./json-body.ts";
import type { Queried } from "./pagination.ts";
import {
  countedLinks,
  PageFields,
  pageOf,
  pageQuery,
  textParams,
} from "./pagination.ts";
import { CreateReleaseRequest } from "./request-bodies.ts";
import { iso } from "./row-schemas.ts";
import { storable } from "./stored-text.ts";

const PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 1000;

const toRelease = (row: ReleaseRecord) => ({
  id: row.id,
  hash_id: row.hashId,
  team_id: row.projectId,
  created_at: iso(row.createdAt),
  metadata: row.metadata,
  version: row.version,
  project: row.project,
});

const releaseNotFound = () => notFound("Release not found.");

const one = (row: Option.Option<ReleaseRecord>) =>
  Option.isSome(row)
    ? Effect.succeed(toRelease(row.value))
    : Effect.fail(releaseNotFound());

const decodedHash = Option.liftThrowable(decodeURIComponent);

const byHash = (projectId: number, hash: string) =>
  Effect.gen(function* releaseByHash() {
    const hashId = decodedHash(hash);
    return Option.isNone(hashId)
      ? yield* releaseNotFound()
      : yield* one(
          yield* (yield* Releases).byHash(projectId, cleanText(hashId.value)),
        );
  });

export const getRelease = (projectId: number, id: string) =>
  Effect.gen(function* releaseById() {
    return isUuid(id)
      ? yield* one(yield* (yield* Releases).get(projectId, id))
      : yield* releaseNotFound();
  });

export const ListReleasesQuery = Schema.Struct({
  ...PageFields,
  version: Schema.optionalKey(
    Schema.String.annotate({ description: "Only releases of this version." }),
  ),
  project: Schema.optionalKey(
    Schema.String.annotate({
      description: "Only releases of this project name.",
    }),
  ),
});
export type ListReleasesQuery = typeof ListReleasesQuery.Type;

export const listReleases = (
  projectId: number,
  query: ListReleasesQuery,
  base: URL,
) =>
  Effect.gen(function* listReleasesPage() {
    const { limit, offset } = pageOf(query, PAGE_SIZE, MAX_PAGE_SIZE);
    const releases = yield* Releases;
    const filter = {
      projectId,
      version: cleanOptionalText(query.version),
      project: cleanOptionalText(query.project),
    };
    const count = yield* releases.count(filter);
    const rows = yield* releases.page({ ...filter, limit, offset });
    return {
      count,
      ...countedLinks(base, { limit, offset, count }),
      results: rows.map((row) => toRelease(row)),
    };
  });

const remoteUrl = (sent: string) => {
  const url = sent.replace(/[#?].*$/su, "");
  const {
    start = "",
    authority = "",
    path = "",
  } = /^(?<start>\/\/|.*?:\/\/)(?<authority>[^/]*)(?<path>.*)$/su.exec(url)
    ?.groups ?? {};
  return start === ""
    ? url
    : `${start}${authority.slice(authority.lastIndexOf("@") + 1)}${path}`;
};

type Metadata = Readonly<Record<string, unknown>>;

const withPlainRemoteUrl = (metadata: Metadata): Metadata => {
  const { git } = metadata;
  return Predicate.isObject(git) && typeof git["remote_url"] === "string"
    ? { ...metadata, git: { ...git, remote_url: remoteUrl(git["remote_url"]) } }
    : metadata;
};

const Text = Schema.optionalKey(Schema.NullOr(Schema.String));
const TextOrNumber = Schema.optionalKey(
  Schema.NullOr(
    Schema.Union([
      Schema.String,
      Schema.Finite.pipe(
        Schema.decodeTo(
          Schema.String,
          SchemaTransformation.transform({
            decode: (number) => (number === 0 ? "" : String(number)),
            encode: Number,
          }),
        ),
      ),
    ]),
  ),
);
const named = (message: string) =>
  Schema.String.annotate({ message })
    .check(Schema.isNonEmpty({ message }), storable)
    .pipe(Schema.annotateKey({ messageMissingKey: message }));

const decodeCreate = bodyDecoder(
  Schema.Struct({
    ...CreateReleaseRequest.fields,
    hash_id: Text,
    version: TextOrNumber,
    project: TextOrNumber,
    metadata: Schema.optionalKey(
      Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
    ),
  }).pipe(
    saying("version, project and hash_id must be strings."),
    Schema.decodeTo(
      Schema.Struct({
        ...CreateReleaseRequest.fields,
        version: named("Version is required"),
        project: named("Project is required"),
      }),
    ),
  ),
);

export const createReleaseAnswer = (
  { request }: { readonly request: HttpServerRequest.HttpServerRequest },
  { projectId }: ProjectCaller["Service"],
) =>
  Effect.gen(function* createRelease() {
    const body = yield* decodeCreate(yield* readJson(request));
    const sentHash = body.hash_id ?? "";
    const hashId =
      sentHash === ""
        ? yield* SecureRandom.SecureRandom.use((random) => random.uuidV4())
        : sentHash;
    const row = yield* (yield* Releases).create({
      projectId,
      hashId,
      version: body.version,
      project: body.project,
      metadata: body.metadata ? withPlainRemoteUrl(body.metadata) : null,
    });
    if (Option.isNone(row)) {
      return yield* validationError(
        "release_hash_in_use",
        `Hash id ${hashId} already in use`,
      );
    }
    return toRelease(row.value);
  });

export const listReleasesAnswer = (
  { query }: Queried<"limit" | "offset" | "version" | "project">,
  { projectId, url }: ProjectCaller["Service"],
) =>
  listReleases(
    projectId,
    { ...pageQuery(query), ...textParams(query, ["version", "project"]) },
    url,
  );

export const getReleaseAnswer = (
  { params }: { readonly params: { readonly id: string } },
  { projectId }: ProjectCaller["Service"],
) => getRelease(projectId, params.id);

export const getReleaseByHashAnswer = (
  { params }: { readonly params: { readonly hash_id: string } },
  { projectId }: ProjectCaller["Service"],
) => byHash(projectId, params.hash_id);
