import type { IngestEvent } from "./envelope.ts";

const COOKIELESS_DISTINCT_ID = "$posthog_cookieless";

export const isCookieless = (
  event: Pick<IngestEvent, "distinctId" | "properties">,
): boolean =>
  event.distinctId === COOKIELESS_DISTINCT_ID ||
  event.properties["$cookieless_mode"] === true;
