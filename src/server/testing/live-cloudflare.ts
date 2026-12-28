import {
  Clock,
  Config,
  Data,
  Duration,
  Effect,
  Option,
  Redacted,
  Schedule,
  Schema,
} from "effect";
import type { HttpMethod } from "effect/http";
import { HttpClient, HttpClientRequest } from "effect/http";

import type { LakeResources } from "../../cloud/lake/lake.ts";
import { LAKE_NAMESPACE, LAKE_TABLE } from "../../cloud/lake/lake.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { STREAM_FIELDS } from "../storage/stream-record.ts";

export const liveCredentials = Config.all({
  accountId: Config.schema(
    Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u)),
    "OPENHAWK_LIVE_ACCOUNT_ID",
  ),
  token: Config.Redacted("OPENHAWK_LIVE_API_TOKEN"),
});

const ROLL_SECONDS = 60;
const CATALOG_NOT_FOUND = 40_401;
const SINK_TOKEN_NOT_READY = 1012;
const RETRIES = 8;
const TOO_MANY_REQUESTS = 429;
const GONE_WITHIN = Duration.minutes(3);
const API = "https://api.cloudflare.com/client/v4/accounts";
const SQL_API = "https://api.sql.cloudflarestorage.com/api/v1/accounts";
const RETRIED_STATUSES = new Set([429, 502, 503, 504]);

export const retriedStatus = (status: number) => RETRIED_STATUSES.has(status);

export const backoff = Schedule.exponential(Duration.seconds(1)).pipe(
  Schedule.jittered,
);
export const BACKOFF_RETRIES = RETRIES;

class CloudflareFailure extends Data.TaggedError("CloudflareFailure")<{
  readonly call: string;
  readonly status: number;
  readonly codes: readonly number[];
  readonly message: string;
}> {}

const Envelope = Schema.Struct({
  success: Schema.Boolean,
  result: Schema.optional(Schema.Unknown),
  errors: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          code: Schema.optional(Schema.Finite),
          message: Schema.String,
        }),
      ),
    ),
  ),
});
const decodeEnvelope = Schema.decodeUnknownOption(
  Schema.fromJsonString(Envelope),
);

const Created = Schema.Struct({ id: Schema.String });
const CreatedStream = Schema.Struct({
  id: Schema.String,
  endpoint: Schema.String,
});
const CatalogState = Schema.Struct({
  status: Schema.String,
  name: Schema.String,
  catalog_uri: Schema.String,
});
const Objects = Schema.Array(Schema.Struct({ key: Schema.String }));

const retriable = (error: unknown) =>
  !(error instanceof CloudflareFailure) || retriedStatus(error.status);

const notAccepted = (error: unknown) =>
  error instanceof CloudflareFailure && error.status === TOO_MANY_REQUESTS;

const gone = (error: unknown) =>
  error instanceof CloudflareFailure &&
  (error.status === 404 || error.codes.includes(CATALOG_NOT_FOUND));

const hidden = (text: string, token: Redacted.Redacted) =>
  text.replaceAll(Redacted.value(token), "<token>");

const cloudflare =
  (
    client: HttpClient.HttpClient,
    accountId: string,
    token: Redacted.Redacted,
  ) =>
  (method: HttpMethod.HttpMethod, path: string, body?: unknown) =>
    Effect.gen(function* cloudflareCall() {
      const request = HttpClientRequest.make(method)(
        `${API}/${accountId}${path}`,
      ).pipe(HttpClientRequest.bearerToken(Redacted.value(token)));
      const response = yield* client.execute(
        body === undefined
          ? request
          : HttpClientRequest.bodyJsonUnsafe(request, body),
      );
      const text = yield* response.text;
      const envelope = decodeEnvelope(text === "" ? "{}" : text);
      const succeeded = Option.exists(envelope, ({ success }) => success);
      if (response.status < 300 && (text === "" || succeeded)) {
        return Option.match(envelope, {
          onNone: (): unknown => null,
          onSome: ({ result }) => result,
        });
      }
      const errors = Option.match(envelope, {
        onNone: () => [],
        onSome: ({ errors: found }) => found ?? [],
      });
      return yield* new CloudflareFailure({
        call: `${method} ${path}`,
        status: response.status,
        codes: errors.flatMap(({ code }) => (code === undefined ? [] : [code])),
        message: hidden(
          errors.map(({ message }) => message).join("; ") || text.slice(0, 200),
          token,
        ),
      });
    }).pipe(
      Effect.retry({
        while: method === "POST" ? notAccepted : retriable,
        schedule: backoff,
        times: RETRIES,
      }),
    );

type Cloudflare = ReturnType<typeof cloudflare>;

const decoded =
  <Value>(schema: Schema.Codec<Value, unknown>) =>
  (result: unknown) =>
    Schema.decodeUnknownEffect(schema)(result).pipe(Effect.orDie);

const deleteQuietly = (api: Cloudflare, path: string) =>
  api("DELETE", path).pipe(
    Effect.asVoid,
    Effect.catchIf(gone, () => Effect.void),
    Effect.orDie,
  );

const emptyBucket = (api: Cloudflare, bucket: string) =>
  Effect.gen(function* empty() {
    for (;;) {
      const objects = yield* api(
        "GET",
        `/r2/buckets/${bucket}/objects?per_page=1000`,
      ).pipe(Effect.flatMap(decoded(Objects)));
      if (objects.length === 0) {
        return;
      }
      yield* api(
        "DELETE",
        `/r2/buckets/${bucket}/objects`,
        objects.map(({ key }) => key),
      );
    }
  }).pipe(Effect.orDie);

const catalogGone = (api: Cloudflare, bucket: string) =>
  api("GET", `/basin-catalog/${bucket}`).pipe(
    Effect.flatMap(decoded(CatalogState)),
    Effect.flatMap(
      ({ status }) =>
        new CloudflareFailure({
          call: `GET /basin-catalog/${bucket}`,
          status: 200,
          codes: [],
          message: `catalog still ${status}`,
        }),
    ),
    Effect.catchIf(gone, () => Effect.void),
  );

const deleteCatalog = (api: Cloudflare, bucket: string) =>
  Effect.gen(function* drop() {
    yield* api("POST", `/basin-catalog/${bucket}/delete?force=true`).pipe(
      Effect.catchIf(gone, () => Effect.void),
      Effect.retry({ schedule: Schedule.spaced(Duration.seconds(10)) }),
      Effect.timeout(GONE_WITHIN),
    );
    yield* catalogGone(api, bucket).pipe(
      Effect.retry({ schedule: Schedule.spaced(Duration.seconds(5)) }),
      Effect.timeout(GONE_WITHIN),
    );
  }).pipe(Effect.orDie);

const makeBucket = (api: Cloudflare, bucket: string) =>
  Effect.acquireRelease(api("POST", "/r2/buckets", { name: bucket }), () =>
    catalogGone(api, bucket).pipe(
      Effect.orDie,
      Effect.andThen(emptyBucket(api, bucket)),
      Effect.andThen(deleteQuietly(api, `/r2/buckets/${bucket}`)),
    ),
  );

const enableCatalog = (api: Cloudflare, accountId: string, bucket: string) =>
  Effect.gen(function* enable() {
    yield* Effect.acquireRelease(
      api("POST", `/basin-catalog/${bucket}/enable`),
      () => deleteCatalog(api, bucket),
    );
    const state = yield* api("GET", `/basin-catalog/${bucket}`).pipe(
      Effect.flatMap(decoded(CatalogState)),
      Effect.filterOrFail(
        ({ status }) => status === "active",
        ({ status }) =>
          new CloudflareFailure({
            call: `GET /basin-catalog/${bucket}`,
            status: 200,
            codes: [],
            message: `catalog ${status}`,
          }),
      ),
      Effect.retry({
        schedule: Schedule.spaced(Duration.seconds(1)),
        times: 30,
      }),
    );
    return {
      accountId,
      bucket,
      warehouse: state.name,
      catalogUri: state.catalog_uri,
      sqlUrl: `${SQL_API}/${accountId}/basin-sql/query/${bucket}`,
    };
  });

const makePart = <Value>(
  api: Cloudflare,
  kind: "streams" | "sinks" | "pipelines",
  body: unknown,
  schema: Schema.Codec<Value, unknown>,
) =>
  Effect.acquireRelease(
    api("POST", `/pipelines/v1/${kind}`, body).pipe(
      Effect.retry({
        while: (error) =>
          error instanceof CloudflareFailure &&
          error.codes.includes(SINK_TOKEN_NOT_READY),
        schedule: Schedule.spaced(Duration.seconds(5)),
        times: 12,
      }),
      Effect.flatMap((result) =>
        Effect.map(decoded(Created)(result), ({ id }) => ({ id, result })),
      ),
    ),
    ({ id }) => deleteQuietly(api, `/pipelines/v1/${kind}/${id}`),
  ).pipe(Effect.flatMap(({ result }) => decoded(schema)(result)));

const STALE_AFTER_MS = Duration.toMillis(Duration.hours(1));
const LIVE_BUCKET = /^openhawk-live-[0-9a-f]{12}$/u;
const LIVE_PART = /^openhawk_live_[0-9a-f]{12}_(?:stream|sink|pipeline)$/u;
const PARTS = ["pipelines", "sinks", "streams"] as const;
const Parts = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    created_at: Schema.String,
  }),
);
const Buckets = Schema.Struct({
  buckets: Schema.Array(
    Schema.Struct({ name: Schema.String, creation_date: Schema.String }),
  ),
});

const removeBucket = (api: Cloudflare, bucket: string) =>
  deleteCatalog(api, bucket).pipe(
    Effect.andThen(emptyBucket(api, bucket)),
    Effect.andThen(deleteQuietly(api, `/r2/buckets/${bucket}`)),
  );

const sweepStale = (api: Cloudflare) =>
  Effect.gen(function* sweep() {
    const now = yield* Clock.currentTimeMillis;
    const stale = (created: string) =>
      now - Date.parse(created) > STALE_AFTER_MS;
    for (const kind of PARTS) {
      const parts = yield* api(
        "GET",
        `/pipelines/v1/${kind}?per_page=100`,
      ).pipe(Effect.flatMap(decoded(Parts)));
      yield* Effect.forEach(
        parts.filter(
          ({ name, created_at }) => LIVE_PART.test(name) && stale(created_at),
        ),
        ({ id }) => deleteQuietly(api, `/pipelines/v1/${kind}/${id}`),
        { discard: true },
      );
    }
    const { buckets } = yield* api(
      "GET",
      "/r2/buckets?per_page=1000&name_contains=openhawk-live-",
    ).pipe(Effect.flatMap(decoded(Buckets)));
    const old = buckets.filter(
      ({ name, creation_date }) =>
        LIVE_BUCKET.test(name) && stale(creation_date),
    );
    yield* Effect.forEach(old, ({ name }) => removeBucket(api, name), {
      discard: true,
    });
    yield* Effect.logInfo(`live lake swept ${old.length} stale buckets`);
  }).pipe(Effect.orDie);

export const provisionLake = Effect.gen(function* provision() {
  const { accountId, token } = yield* liveCredentials;
  const client = yield* HttpClient.HttpClient;
  const api = cloudflare(client, accountId, token);
  const run = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const bucket = `openhawk-live-${run}`;
  const part = `openhawk_live_${run}`;
  yield* sweepStale(api);
  yield* Effect.logInfo(`live lake ${bucket}, pipeline ${part}`);

  yield* makeBucket(api, bucket);
  const catalog = yield* enableCatalog(api, accountId, bucket);
  const stream = yield* makePart(
    api,
    "streams",
    {
      name: `${part}_stream`,
      format: { type: "json" },
      schema: { fields: STREAM_FIELDS },
      http: { enabled: true, authentication: true },
      worker_binding: { enabled: false },
    },
    CreatedStream,
  );
  yield* makePart(
    api,
    "sinks",
    {
      name: `${part}_sink`,
      type: "basin_catalog",
      config: {
        account_id: accountId,
        bucket,
        namespace: LAKE_NAMESPACE,
        table_name: LAKE_TABLE,
        token: Redacted.value(token),
        rolling_policy: { interval_seconds: ROLL_SECONDS },
      },
      format: { type: "parquet" },
    },
    Created,
  );
  yield* makePart(
    api,
    "pipelines",
    {
      name: `${part}_pipeline`,
      sql: `INSERT INTO ${part}_sink SELECT * FROM ${part}_stream`,
    },
    Created,
  );

  const lake: LakeResources = {
    bucket: {
      get: () => Promise.resolve(null),
      head: () => Promise.resolve(null),
    },
    catalog,
    token: Redacted.value(token),
  };
  const send = (rows: readonly StreamRecord[]) =>
    HttpClientRequest.post(stream.endpoint).pipe(
      HttpClientRequest.bearerToken(Redacted.value(token)),
      HttpClientRequest.bodyJsonUnsafe(rows),
      (request) => client.execute(request),
      Effect.flatMap((response) =>
        response.status === 200
          ? Effect.void
          : Effect.flatMap(
              response.text,
              (text) =>
                new CloudflareFailure({
                  call: "POST stream",
                  status: response.status,
                  codes: [],
                  message: hidden(text.slice(0, 200), token),
                }),
            ),
      ),
      Effect.retry({ while: notAccepted, schedule: backoff, times: RETRIES }),
    );
  return { bucket, lake, send, client };
});
