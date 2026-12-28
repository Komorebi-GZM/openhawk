export const TEST_ERROR_DISTINCT_ID = "openhawk-test-error";
export const TEST_ERROR_TYPE = "OpenHawkTestError";
const TEST_ERROR_MESSAGE =
  "Test error sent from OpenHawk's Errors page. You can resolve it.";
export const TEST_ERROR_PATH = "/i/v0/e/";

interface TestErrorEvent {
  readonly uuid: string;
  readonly event: "$exception";
  readonly timestamp: string;
  readonly properties: Readonly<Record<string, unknown>>;
}

export const testErrorEvent = (uuid: string, at: Date): TestErrorEvent => ({
  uuid,
  event: "$exception",
  timestamp: at.toISOString(),
  properties: {
    distinct_id: TEST_ERROR_DISTINCT_ID,
    $lib: "web",
    $exception_level: "error",
    $exception_fingerprint: TEST_ERROR_TYPE,
    $exception_list: [
      {
        type: TEST_ERROR_TYPE,
        value: TEST_ERROR_MESSAGE,
        mechanism: { type: "generic", handled: true, synthetic: false },
      },
    ],
    $process_person_profile: false,
  },
});

export const testErrorBatch = (token: string, uuid: string, at: Date) => ({
  api_key: token,
  batch: [testErrorEvent(uuid, at)],
});
