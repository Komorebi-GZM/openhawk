import { describe, expect, it } from "@effect/vitest";

import { configJson } from "./remote-config.ts";

const RECORDING_CONFIG = {
  analytics: { endpoint: "/i/v0/e/" },
  autocaptureExceptions: true,
  autocapture_opt_out: false,
  captureDeadClicks: false,
  capturePerformance: {
    network_timing: true,
    web_vitals: true,
    web_vitals_allowed_metrics: null,
  },
  conversations: false,
  defaultIdentifiedOnly: true,
  elementsChainAsString: true,
  errorTracking: { autocaptureExceptions: true, suppressionRules: [] },
  hasFeatureFlags: false,
  heatmaps: false,
  logs: { captureConsoleLogs: false },
  productTours: false,
  push: { appIds: [] },
  sessionRecording: {
    canvasFps: null,
    canvasQuality: null,
    consoleLogRecordingEnabled: true,
    endpoint: "/s/",
    eventTriggers: [],
    linkedFlag: null,
    masking: null,
    minimumDurationMilliseconds: null,
    networkPayloadCapture: null,
    recordCanvas: false,
    recorderVersion: "v2",
    sampleRate: null,
    scriptConfig: { script: "posthog-recorder" },
    triggerMatchType: null,
    urlBlocklist: [],
    urlTriggers: [],
    version: 1,
  },
  siteApps: [],
  supportedCompression: ["gzip", "gzip-js"],
  surveys: false,
};

const DEFAULT_CONFIG = { ...RECORDING_CONFIG, sessionRecording: false };

const recording = (
  settings: Record<string, unknown>,
  headers: Record<string, string> = {},
) =>
  configJson({ session_recording_opt_in: true, ...settings }, headers)[
    "sessionRecording"
  ];

const DOMAINS = [
  "https://app.shop.test",
  "https://*.wild.test",
  "https://pr-*.preview.test",
  "https://ab*ba.short.test",
  "https://a*b*c.many.test",
];

const group = (conditions: object) => ({
  id: "g",
  sampleRate: 0.5,
  conditions,
});

describe("remote config", () => {
  it("sends a project with default settings the config it always had, recording off", () => {
    expect(JSON.stringify(configJson({}, {}))).toBe(
      JSON.stringify(DEFAULT_CONFIG),
    );
  });

  it("sends the full recording config once the project turns recording on", () => {
    expect(
      JSON.stringify(configJson({ session_recording_opt_in: true }, {})),
    ).toBe(JSON.stringify(RECORDING_CONFIG));
  });

  it("turns recording off with the project's opt-in", () => {
    expect(recording({ session_recording_opt_in: false })).toBe(false);
    expect(recording({ session_recording_opt_in: true })).toMatchObject({
      endpoint: "/s/",
    });
  });

  it("sends a sample rate of 1 as no sample rate, as PostHog does", () => {
    expect(recording({ session_recording_sample_rate: "1.00" })).toMatchObject({
      sampleRate: null,
    });
    expect(recording({ session_recording_sample_rate: "0.10" })).toMatchObject({
      sampleRate: "0.1",
    });
    expect(recording({ session_recording_sample_rate: "0.00" })).toMatchObject({
      sampleRate: "0",
    });
  });

  it("sends no sample rate for a stored value that isn't a number", () => {
    expect(recording({ session_recording_sample_rate: "abc" })).toMatchObject({
      sampleRate: null,
    });
  });

  it("keeps console logs out of PostHog Logs, which OpenHawk doesn't serve", () => {
    expect(
      configJson({ logs_settings: { capture_console_logs: true } }, {})["logs"],
    ).toEqual({ captureConsoleLogs: false });
  });

  it.each([
    ["the listed origin", { origin: "https://app.shop.test" }],
    ["www of a listed host", { origin: "https://www.app.shop.test" }],
    ["a listed page's referer", { referer: "https://app.shop.test/cart?a=1" }],
    ["a wildcard's subdomain", { origin: "https://a.b.wild.test" }],
    ["a wildcard inside a name", { origin: "https://pr-12.preview.test" }],
    ["several wildcards", { origin: "https://a-b-b-c.many.test" }],
    ["wildcards that stand for nothing", { origin: "https://abc.many.test" }],
    ["a mobile SDK", { "user-agent": "posthog-ios/3.0.0" }],
  ])("records on %s", (_name, headers) => {
    expect(recording({ recording_domains: DOMAINS }, headers)).toEqual(
      RECORDING_CONFIG.sessionRecording,
    );
  });

  it("reads a domain of many wildcards in time", () => {
    expect(
      recording(
        { recording_domains: [`https://${"a*".repeat(5)}.example.com`] },
        { origin: `https://${"a".repeat(200)}b.example.org` },
      ),
    ).toBe(false);
  });

  it.each([
    ["another site", { origin: "https://evil.test" }],
    ["a name that only ends the same", { origin: "https://notwild.test" }],
    ["a wildcard's bare host", { origin: "https://wild.test" }],
    [
      "a listed host inside a longer one",
      { origin: "https://app.shop.test.evil.test" },
    ],
    [
      "a dot the pattern means literally",
      { origin: "https://pr-1.previewxtest" },
    ],
    ["text the pattern would use twice", { origin: "https://aba.short.test" }],
    ["wildcards out of order", { origin: "https://a-c-b.many.test" }],
    ["an opaque origin", { origin: "null" }],
    ["a request that names no page", {}],
  ])("doesn't record on %s", (_name, headers) => {
    expect(recording({ recording_domains: DOMAINS }, headers)).toBe(false);
  });

  it("records nowhere when no listed domain can be read, and everywhere when none is listed", () => {
    const headers = { origin: "https://shop.test" };
    expect(recording({ recording_domains: ["shop.test"] }, headers)).toBe(
      false,
    );
    for (const domains of [[], null]) {
      expect(recording({ recording_domains: domains }, headers)).toEqual(
        RECORDING_CONFIG.sessionRecording,
      );
    }
  });

  it("sends trigger groups as posthog-js reads them, with the older fields beside them", () => {
    expect(
      recording({
        session_recording_event_trigger_config: ["purchase"],
        session_recording_trigger_groups: {
          version: 2,
          groups: [
            group({ matchType: "any", events: ["paid", { name: "left" }] }),
            group({ flag: { id: 1, key: "beta" } }),
            group({ flag: { id: 1, key: "beta", variant: "b" } }),
            group({ flag: { id: 1 } }),
            { id: "no conditions" },
          ],
        },
      }),
    ).toEqual({
      ...RECORDING_CONFIG.sessionRecording,
      eventTriggers: ["purchase"],
      version: 2,
      triggerGroups: [
        group({
          matchType: "any",
          events: [{ name: "paid" }, { name: "left" }],
        }),
        group({ flag: "beta" }),
        group({ flag: { flag: "beta", variant: "b" } }),
        group({ flag: { id: 1 } }),
      ],
    });
  });

  it.each([
    ["no readable group", { groups: [{ id: "a" }] }],
    ["groups that aren't a list", { groups: "a" }],
    [
      "events that aren't a list",
      { groups: [{ conditions: { events: "a" } }] },
    ],
  ])("doesn't record when saved trigger groups have %s", (_name, saved) => {
    expect(recording({ session_recording_trigger_groups: saved })).toBe(false);
  });
});
