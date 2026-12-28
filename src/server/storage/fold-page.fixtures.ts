import { at } from "../testing/fold-pages.ts";
import type { RecordingInfo } from "./stream-replay.ts";

export const block = (
  uuid: number,
  objectKey: string,
  offsetMs: number,
  windowMs: number,
): RecordingInfo => {
  const base = Date.parse(at);
  return {
    projectId: 1,
    sessionId: "s1",
    uuid: `00000000-0000-4000-8000-${String(uuid).padStart(12, "0")}`,
    distinctId: "actor",
    startMs: base + offsetMs,
    endMs: base + offsetMs + 1000,
    firstUrl: null,
    size: 100 + offsetMs / 1000,
    snapshotSource: "web",
    snapshotLibrary: "web",
    clockErrorMinutes: 0,
    snapshots: [
      {
        uuid: `00000000-0000-4000-8000-${String(uuid).padStart(12, "0")}`,
        firstMs: base + offsetMs,
        sessionFirstMs: base - windowMs,
        sessionLastMs: base + windowMs,
        clickCount: 1,
        keypressCount: 0,
        mouseActivityCount: 0,
        consoleLogCount: 0,
        consoleWarnCount: 0,
        consoleErrorCount: 0,
        activeMilliseconds: 5,
        eventCount: 2,
      },
    ],
    objectKey,
  };
};

export const during = (
  info: RecordingInfo,
  session: {
    readonly sessionFirstMs?: number;
    readonly sessionLastMs?: number;
  },
): RecordingInfo => ({
  ...info,
  snapshots: info.snapshots.map((snapshot) => ({ ...snapshot, ...session })),
});

export const sessionStart = ({ snapshots }: RecordingInfo): number =>
  Math.min(...snapshots.map(({ sessionFirstMs }) => sessionFirstMs));

export const sessionEnd = ({ snapshots }: RecordingInfo): number =>
  Math.max(...snapshots.map(({ sessionLastMs }) => sessionLastMs));
