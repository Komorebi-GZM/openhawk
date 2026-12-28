import type { RejectReason } from "./basin-page.ts";
import { WarningThrottle, warnThrottled } from "./warning-throttle.ts";

const isolateThrottle = new WarningThrottle<RejectReason>();

export const warnRejectedRows = (
  reasons: readonly RejectReason[],
  throttle = isolateThrottle,
) =>
  warnThrottled(reasons, throttle, (reason, count) => ({
    event: "basin_rejected_row",
    reason,
    count,
  }));
