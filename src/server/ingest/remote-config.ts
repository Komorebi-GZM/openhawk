import { Clock, Effect } from "effect";

import { SETTING_DEFAULTS } from "../api/project-table.ts";
import { storedMasking } from "../api/recording-masking.ts";
import { newUuid } from "../lib/ids.ts";
import { isJsonRecord } from "../lib/json.ts";
import type { StoredSettings } from "./project-tokens.ts";
import type { RequestHeaders } from "./recording-domains.ts";
import { mayRecordHere } from "./recording-domains.ts";
import { triggerGroupsForSdk } from "./trigger-groups.ts";

const truthy = (value: unknown): boolean => {
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  return isJsonRecord(value) ? Object.keys(value).length > 0 : Boolean(value);
};

const orNull = (value: unknown): unknown => (truthy(value) ? value : null);

const getOr = (value: unknown, name: string, fallback: unknown): unknown =>
  isJsonRecord(value) && Object.hasOwn(value, name) ? value[name] : fallback;

const sampleRateOf = (value: unknown): string | null => {
  const rate = value === null ? Number.NaN : Number(value);
  if (!Number.isFinite(rate)) {
    return null;
  }
  return rate === 1 ? null : String(rate);
};

type Setting = (name: string) => unknown;

export const recordsSessions = (stored: StoredSettings): boolean =>
  (Object.hasOwn(stored, "session_recording_opt_in")
    ? stored["session_recording_opt_in"]
    : SETTING_DEFAULTS["session_recording_opt_in"]) === true;

const sessionRecordingOf = (setting: Setting): unknown => {
  const triggerGroups = triggerGroupsForSdk(
    setting("session_recording_trigger_groups"),
  );
  if (triggerGroups === "unreadable") {
    return false;
  }
  const recorderScript = getOr(
    setting("extra_settings"),
    "recorder_script",
    null,
  );
  const canvas = getOr(
    setting("session_replay_config"),
    "record_canvas",
    false,
  );
  return {
    canvasFps: truthy(canvas) ? 3 : null,
    canvasQuality: truthy(canvas) ? "0.4" : null,
    consoleLogRecordingEnabled: truthy(setting("capture_console_log_opt_in")),
    endpoint: "/s/",
    eventTriggers: setting("session_recording_event_trigger_config"),
    linkedFlag: null,
    masking: orNull(storedMasking(setting("session_recording_masking_config"))),
    minimumDurationMilliseconds: orNull(
      setting("session_recording_minimum_duration_milliseconds"),
    ),
    networkPayloadCapture: orNull(
      setting("session_recording_network_payload_capture_config"),
    ),
    recordCanvas: canvas,
    recorderVersion: "v2",
    sampleRate: sampleRateOf(setting("session_recording_sample_rate")),
    scriptConfig: truthy(recorderScript) ? { script: recorderScript } : null,
    triggerMatchType: setting("session_recording_trigger_match_type_config"),
    urlBlocklist: setting("session_recording_url_blocklist_config"),
    urlTriggers: setting("session_recording_url_trigger_config"),
    ...(triggerGroups === undefined
      ? { version: 1 }
      : { version: 2, triggerGroups }),
  };
};

const remoteConfig = (
  stored: StoredSettings,
  headers: RequestHeaders,
): Record<string, unknown> => {
  const setting: Setting = (name) =>
    Object.hasOwn(stored, name) ? stored[name] : SETTING_DEFAULTS[name];
  const exceptions = truthy(setting("autocapture_exceptions_opt_in"));
  const performance = truthy(setting("capture_performance_opt_in"));
  const webVitals = truthy(setting("autocapture_web_vitals_opt_in"));
  return {
    analytics: { endpoint: "/i/v0/e/" },
    autocaptureExceptions: exceptions,
    autocapture_opt_out: truthy(setting("autocapture_opt_out")),
    captureDeadClicks: truthy(setting("capture_dead_clicks")),
    capturePerformance:
      performance || webVitals
        ? {
            network_timing: performance,
            web_vitals: webVitals,
            web_vitals_allowed_metrics: setting(
              "autocapture_web_vitals_allowed_metrics",
            ),
          }
        : false,
    conversations: false,
    defaultIdentifiedOnly: true,
    elementsChainAsString: true,
    errorTracking: { autocaptureExceptions: exceptions, suppressionRules: [] },
    hasFeatureFlags: false,
    heatmaps: false,
    logs: { captureConsoleLogs: false },
    productTours: false,
    push: { appIds: [] },
    sessionRecording:
      recordsSessions(stored) &&
      mayRecordHere(setting("recording_domains"), headers)
        ? sessionRecordingOf(setting)
        : false,
    supportedCompression: ["gzip", "gzip-js"],
    surveys: false,
  };
};

export const remoteConfigScript = (
  token: string,
  stored: StoredSettings,
  headers: RequestHeaders,
): string =>
  [
    "(function() {",
    "  window._POSTHOG_REMOTE_CONFIG = window._POSTHOG_REMOTE_CONFIG || {};",
    `  window._POSTHOG_REMOTE_CONFIG[${JSON.stringify(token)}] = {`,
    `    config: ${JSON.stringify(remoteConfig(stored, headers))},`,
    "    siteApps: []",
    "  }",
    "})();",
  ].join("\n");

export const configJson = (
  stored: StoredSettings,
  headers: RequestHeaders,
): Record<string, unknown> => {
  const { supportedCompression, surveys, ...rest } = remoteConfig(
    stored,
    headers,
  );
  return { ...rest, siteApps: [], supportedCompression, surveys };
};

const decision = Effect.all({
  requestId: newUuid,
  evaluatedAt: Clock.currentTimeMillis,
});

export const flagsResponse = (options: {
  readonly version: number | undefined;
  readonly config: boolean;
  readonly settings: StoredSettings;
  readonly headers: RequestHeaders;
}) =>
  Effect.map(decision, ({ requestId, evaluatedAt }) =>
    options.version !== undefined && options.version < 2
      ? {
          errorsWhileComputingFlags: false,
          featureFlags: {},
          featureFlagPayloads: {},
          requestId,
          evaluatedAt,
        }
      : {
          errorsWhileComputingFlags: false,
          flags: {},
          requestId,
          evaluatedAt,
          ...(options.version === undefined || options.config
            ? configJson(options.settings, options.headers)
            : {}),
        },
  );

export const decideResponse = (options: {
  readonly version: number | undefined;
  readonly config: boolean;
  readonly settings: StoredSettings;
  readonly headers: RequestHeaders;
}) =>
  Effect.map(decision, ({ requestId, evaluatedAt }) => {
    const config = options.config
      ? configJson(options.settings, options.headers)
      : {};
    const version = options.version ?? 1;
    if (version >= 4) {
      return {
        errorsWhileComputingFlags: false,
        flags: {},
        requestId,
        evaluatedAt,
        ...config,
      };
    }
    if (version === 3) {
      return {
        errorsWhileComputingFlags: false,
        featureFlags: {},
        featureFlagPayloads: {},
        requestId,
        evaluatedAt,
        ...config,
      };
    }
    return {
      featureFlags: version === 2 ? {} : [],
      requestId,
      evaluatedAt,
      ...config,
    };
  });

export const flagsGetResponse = Effect.map(
  decision,
  ({ requestId, evaluatedAt }) => ({
    errorsWhileComputingFlags: false,
    flags: {},
    requestId,
    evaluatedAt,
    isAuthenticated: false,
    supportedCompression: ["gzip", "gzip-js"],
    sessionRecording: false,
    toolbarParams: {},
    config: { enable_collect_everything: true },
  }),
);
