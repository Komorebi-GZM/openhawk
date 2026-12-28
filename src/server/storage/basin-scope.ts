import { sqlString } from "../../cloud/lake/lake-sql.ts";
import { lakeTimeMs } from "../../cloud/lake/lake-timestamp.ts";
import type { IdentityBuild } from "../../identity-log/identity-log.ts";
import type { Fence } from "../../lake-scope/lake-scope.ts";
import type { EarlyRead } from "../hawkql/early-read.ts";
import { R2_SQL } from "../hawkql/engines/r2-sql.ts";
import { internal } from "../hawkql/errors.ts";
import type { Engine } from "../hawkql/printer.ts";
import { instant, printScope } from "../hawkql/scope-printer.ts";
import type { DualPlan } from "./identity-dual.ts";
import { dualPlan } from "./identity-dual.ts";
import type { PersonKeyEntry } from "./person-identity.ts";

export { personKeySql } from "../hawkql/scope-printer.ts";
export { compareBytes } from "../hawkql/unpack.ts";

export interface ScopeRange {
  readonly lower?: string;
  readonly upper?: string;
  readonly events?: readonly string[];
}

const DAY_MS = 86_400_000;
export const FUTURE_CLAMP_MS = 23 * 3_600_000;
export const INGEST_CLOCK_MARGIN_MS = 24 * 3_600_000;

const msOf = (text: string | undefined): number | undefined => {
  if (text === undefined) {
    return undefined;
  }
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? lakeTimeMs(ms) : undefined;
};

const dayOf = (ms: number) => ms - (((ms % DAY_MS) + DAY_MS) % DAY_MS);

const rankDays = (floor: string, range: ScopeRange | undefined) => {
  const floorMs = msOf(floor);
  if (floorMs === undefined) {
    throw internal("Invalid floor");
  }
  const lower = msOf(range?.lower);
  const upper = msOf(range?.upper);
  const from = dayOf(Math.max(lower ?? floorMs, floorMs));
  return {
    from,
    ingestFrom: from - FUTURE_CLAMP_MS - INGEST_CLOCK_MARGIN_MS,
    ...(upper === undefined ? {} : { to: dayOf(upper) + DAY_MS }),
    ...(range?.events === undefined ? {} : { events: range.events }),
  };
};

export interface ScopePlan {
  readonly projectId: number;
  readonly floor: string;
  readonly erasures: readonly {
    readonly distinctId: string;
    readonly cutoff: string;
  }[];
  readonly identity?: DualPlan;
  readonly identityFences: boolean;
  readonly values?: readonly string[];
  readonly personKeys?: readonly PersonKeyEntry[];
  readonly scopes: readonly {
    readonly name: string;
    readonly from: number;
    readonly to?: number;
    readonly ingestFrom: number;
    readonly events?: readonly string[];
  }[];
}

export const usesPersonKey = (query: string): boolean =>
  /\bperson_key\b/iu.test(query);

export const SCOPED_TOO_LARGE = "Scoped SQL exceeds Basin limit";
const SCOPED_EVENTS = "openhawk_scoped_events";
const SCOPE_SOURCE = /^openhawk_scoped_events_[1-9]\d{0,5}$/u;

interface EventsScope {
  readonly name: string;
  readonly range: ScopeRange;
}

export interface PerReferenceScopes {
  readonly sql: string;
  readonly scopes: readonly EventsScope[];
  readonly early?: EarlyRead;
}
export type ScopeName = "events" | typeof SCOPED_EVENTS;

export interface ScopeOptions {
  readonly personKeys?: readonly PersonKeyEntry[] | undefined;
  readonly build?:
    | (Pick<IdentityBuild, "id" | "batch" | "rows" | "checksum" | "base"> & {
        readonly hasErasures?: boolean;
      })
    | undefined;
  readonly range?: ScopeRange | undefined;
  readonly perReference?: PerReferenceScopes | undefined;
  readonly early?: EarlyRead | undefined;
}

const everyEvent = (
  scopes: readonly { readonly name: string; readonly range?: ScopeRange }[],
) =>
  scopes.map(({ name, range }) => {
    const { events: _events, ...days } = range ?? {};
    return { name, range: days };
  });

export const scopedIn =
  (engine: Engine) =>
  (name: ScopeName) =>
  (
    projectId: number,
    fences: readonly Fence[],
    query: string,
    { personKeys, build, range, perReference, early }: ScopeOptions = {},
  ) => {
    if (
      !Number.isSafeInteger(projectId) ||
      projectId <= 0 ||
      fences.length === 0
    ) {
      throw internal("Missing visibility state");
    }
    const erasures = fences.flatMap(({ distinct_id, cutoff }) => {
      if (distinct_id === null && cutoff === null) {
        return [];
      }
      if (distinct_id === null || cutoff === null) {
        throw internal("Incomplete cutoff");
      }
      sqlString(distinct_id);
      instant(cutoff);
      return [{ distinctId: distinct_id, cutoff }];
    });
    if (
      (usesPersonKey(query) ||
        (perReference !== undefined && usesPersonKey(perReference.sql))) &&
      personKeys === undefined
    ) {
      throw internal("Missing person overrides");
    }
    const cutoffs = new Map(
      erasures.map(({ distinctId, cutoff }) => [distinctId, cutoff]),
    );
    const shownKeys = personKeys?.map((entry) => {
      const cutoff = cutoffs.get(entry.distinctId);
      return cutoff === undefined
        ? entry
        : {
            ...entry,
            retired: entry.retired.filter(({ through }) => through > cutoff),
          };
    });
    const floor = fences[0]?.floor ?? "";
    const identity =
      build === undefined ? undefined : dualPlan(projectId, build);
    instant(floor);
    const scopeSql = (
      text: string,
      ranges: readonly { readonly name: string; readonly range?: ScopeRange }[],
      values?: readonly string[],
    ): string | undefined =>
      printScope(
        engine,
        {
          projectId,
          floor,
          erasures,
          ...(identity === undefined ? {} : { identity }),
          identityFences: build?.hasErasures === true,
          ...(values === undefined ? {} : { values }),
          ...(usesPersonKey(text) ? { personKeys: shownKeys ?? [] } : {}),
          scopes: ranges.map(({ name: cte, range: own }) => ({
            name: cte,
            ...rankDays(floor, own),
          })),
        },
        text,
      );
    if (
      perReference !== undefined &&
      (name !== SCOPED_EVENTS ||
        perReference.scopes.some(
          (scope) => scope.name !== name && !SCOPE_SOURCE.test(scope.name),
        ))
    ) {
      throw internal("Invalid scope name");
    }
    const whole = [{ name, ...(range === undefined ? {} : { range }) }];
    const accepted = (
      text: string,
      ranges: Parameters<typeof scopeSql>[1],
      values?: readonly string[],
    ) => {
      const forms = ranges.some((scope) => scope.range?.events !== undefined)
        ? [ranges, everyEvent(ranges)]
        : [ranges];
      for (const form of forms) {
        const scoped = scopeSql(text, form, values);
        if (scoped !== undefined && engine.accepts(scoped)) {
          return scoped;
        }
      }
      return null;
    };
    for (const form of [
      ...(perReference === undefined ? [] : [perReference]),
      { sql: query, scopes: whole, early },
    ]) {
      const today = accepted(form.sql, form.scopes);
      if (today !== null) {
        const read = engine.readsEarly === true ? form.early : undefined;
        return (
          (read === undefined
            ? null
            : accepted(read.sql, form.scopes, read.values)) ?? today
        );
      }
    }
    const scoped = scopeSql(query, everyEvent(whole));
    if (scoped === undefined) {
      throw internal(SCOPED_TOO_LARGE);
    }
    return scoped;
  };

export const scopedAs = scopedIn(R2_SQL);

export const scopedEvents = scopedAs("events");

export const samePolicy = (before: readonly Fence[], after: readonly Fence[]) =>
  before.length > 0 &&
  before.length === after.length &&
  before.every((prev, index) => {
    const next = after[index];
    if (!next) {
      return false;
    }
    return (
      prev.incarnation === next.incarnation &&
      prev.days === next.days &&
      (prev.expired === next.expired ||
        (next.expired !== null && next.expired !== next.floor)) &&
      prev.distinct_id === next.distinct_id &&
      prev.cutoff === next.cutoff
    );
  });
