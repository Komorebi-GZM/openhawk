import { Duration, Effect, Option, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import type { LakeResources } from "../../cloud/lake/lake.ts";
import { LAKE_NAMESPACE, LAKE_TABLE } from "../../cloud/lake/lake.ts";
import {
  IDENTITY_BUILD_TABLE,
  IDENTITY_NAMESPACE,
} from "../../server/storage/identity-build-rows.ts";
import type {
  LakeUpkeep,
  UpkeepConfig,
  UpkeepPlace,
} from "../../server/storage/lake-upkeep.ts";
import { PLACE_NAMES, UpkeepFailed } from "../../server/storage/lake-upkeep.ts";

const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";

const Compaction = Schema.Struct({
  state: Schema.String,
  target_size_mb: Schema.optional(Schema.String),
  next_eligible_at: Schema.optional(Schema.Unknown),
  next_eligible_reason: Schema.optional(Schema.Unknown),
});
const Expiration = Schema.Struct({
  state: Schema.String,
  max_snapshot_age: Schema.optional(Schema.String),
  min_snapshots_to_keep: Schema.optional(Schema.Number),
});
const MaintenanceConfig = Schema.Struct({
  compaction: Schema.optional(Compaction),
  snapshot_expiration: Schema.optional(Expiration),
});

const Envelope = Schema.Struct({
  success: Schema.Boolean,
  errors: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          code: Schema.optional(Schema.Number),
          message: Schema.String,
        }),
      ),
    ),
  ),
  result: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        maintenance_config: Schema.optional(MaintenanceConfig),
        credential_status: Schema.optional(Schema.String),
      }),
    ),
  ),
});
const decodeEnvelope = Schema.decodeUnknownOption(Envelope);

const WHOLE = /^(?:0|[1-9]\d*)$/u;
const AGE = /^(?<count>0|[1-9]\d*)(?<unit>[dh])$/u;

const wholeOf = (text: string | undefined) =>
  text !== undefined && WHOLE.test(text) ? Number(text) : undefined;

const ageText = (age: Duration.Duration) => {
  const hours = Duration.toHours(age);
  return hours % 24 === 0 ? `${hours / 24}d` : `${hours}h`;
};

const ageOf = (text: string | undefined) => {
  const { count, unit } = AGE.exec(text ?? "")?.groups ?? {};
  const hours = Number(count) * (unit === "d" ? 24 : 1);
  const age = Duration.hours(hours);
  return count !== undefined && ageText(age) === text ? age : undefined;
};

const timeOf = (value: unknown) => {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(time) ? undefined : time;
};

const onOf = (setting: { readonly state: string } | undefined) => {
  if (setting?.state === "enabled") {
    return true;
  }
  return setting?.state === "disabled" ? false : undefined;
};

const configOf = (result: typeof Envelope.Type.result): UpkeepConfig => {
  const config = result?.maintenance_config;
  const compacting = onOf(config?.compaction);
  const expiring = onOf(config?.snapshot_expiration);
  const target = config?.compaction?.target_size_mb;
  return {
    compaction:
      compacting === undefined
        ? undefined
        : {
            on: compacting,
            targetMb: wholeOf(target),
            nextAt: timeOf(config?.compaction?.next_eligible_at),
            running:
              config?.compaction?.next_eligible_reason === "running"
                ? true
                : undefined,
          },
    expiration:
      expiring === undefined
        ? undefined
        : {
            on: expiring,
            olderThan: ageOf(config?.snapshot_expiration?.max_snapshot_age),
            keepLast: config?.snapshot_expiration?.min_snapshots_to_keep,
          },
    credentialStored:
      result?.credential_status === "present" ? true : undefined,
  };
};

const state = (on: boolean) => (on ? "enabled" : "disabled");

const bodyOf = ({ compaction, expiration }: UpkeepConfig) => ({
  compaction:
    compaction === undefined
      ? undefined
      : {
          state: state(compaction.on),
          target_size_mb: compaction.targetMb?.toString(),
        },
  snapshot_expiration:
    expiration === undefined
      ? undefined
      : {
          state: state(expiration.on),
          max_snapshot_age:
            expiration.olderThan === undefined
              ? undefined
              : ageText(expiration.olderThan),
          min_snapshots_to_keep: expiration.keepLast,
        },
});

export const r2CatalogUpkeep = (lake: LakeResources) =>
  Effect.map(
    Effect.service(HttpClient.HttpClient),
    (client): LakeUpkeep["Service"] => {
      const catalog = `${CLOUDFLARE_API}/accounts/${encodeURIComponent(lake.catalog.accountId)}/basin-catalog/${encodeURIComponent(lake.catalog.bucket)}`;
      const urls: Record<UpkeepPlace, string> = {
        catalog: `${catalog}/maintenance-configs`,
        events: `${catalog}/namespaces/${LAKE_NAMESPACE}/tables/${LAKE_TABLE}/maintenance-configs`,
        identity: `${catalog}/namespaces/${IDENTITY_NAMESPACE}/tables/${IDENTITY_BUILD_TABLE}/maintenance-configs`,
      };
      const redact = (text: string) =>
        text.replaceAll(lake.token, "<BASIN_TOKEN>");
      const call = (
        what: string,
        request: HttpClientRequest.HttpClientRequest,
        mayBeMissing = false,
      ) =>
        Effect.gen(function* () {
          const response = yield* client
            .execute(HttpClientRequest.bearerToken(request, lake.token))
            .pipe(
              Effect.mapError(
                (cause) =>
                  new UpkeepFailed({
                    message: redact(
                      `${what}: Cloudflare couldn't be reached: ${cause.message}`,
                    ),
                  }),
              ),
            );
          const body = decodeEnvelope(
            yield* Effect.orElseSucceed(response.json, () => null),
          );
          if (mayBeMissing && response.status === 404) {
            return Option.none<typeof Envelope.Type>();
          }
          if (
            Option.isNone(body) ||
            !body.value.success ||
            response.status < 200 ||
            response.status >= 300
          ) {
            const reasons = Option.match(body, {
              onNone: () => [],
              onSome: ({ errors }) =>
                (errors ?? []).map(({ code, message }) =>
                  code === undefined ? message : `${code} ${message}`,
                ),
            });
            return yield* new UpkeepFailed({
              message: redact(
                `${what}: Cloudflare answered ${response.status}${reasons.length > 0 ? ` (${reasons.join("; ")})` : ""}`,
              ),
            });
          }
          return body;
        });
      return {
        read: (place) =>
          Effect.map(
            call(
              `read ${PLACE_NAMES[place]}`,
              HttpClientRequest.get(urls[place]),
              place !== "catalog",
            ),
            Option.map((body) => configOf(body.result)),
          ),
        write: (place, config) =>
          Effect.asVoid(
            call(
              `set ${PLACE_NAMES[place]}`,
              HttpClientRequest.post(urls[place]).pipe(
                HttpClientRequest.bodyJsonUnsafe(bodyOf(config)),
              ),
            ),
          ),
        storeCredential: Effect.asVoid(
          call(
            "store the catalog credential",
            HttpClientRequest.post(`${catalog}/credential`).pipe(
              HttpClientRequest.bodyJsonUnsafe({ token: lake.token }),
            ),
          ),
        ),
        redact,
      };
    },
  );
