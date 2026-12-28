import { clockCorrectionMs, clockJumpMs } from "@/shared/recording-clock";

interface Frame {
  readonly clockError: number;
  readonly event: { readonly timestamp: number };
}

export interface FrameClock {
  readonly error: number;
  readonly correctedBy: number;
}

interface OnOneClock<Stored> {
  readonly correctedBy: number;
  readonly clocks: readonly FrameClock[];
  readonly events: readonly Stored[];
}

export const onOneClock = <Stored extends Frame>(
  frames: readonly Stored[],
): OnOneClock<Stored> => {
  const errors = frames
    .map(({ clockError }) => clockError)
    .toSorted((left, right) => left - right);
  const usual = errors[Math.floor(errors.length / 2)] ?? 0;
  return {
    correctedBy: clockCorrectionMs(usual),
    clocks: [...new Set(errors)].map((error) => ({
      error,
      correctedBy: clockCorrectionMs(error) - clockJumpMs(error, usual),
    })),
    events: frames.map((frame) => {
      const jump =
        frame.clockError === 0 ? 0 : clockJumpMs(frame.clockError, usual);
      return jump === 0
        ? frame
        : {
            ...frame,
            event: { ...frame.event, timestamp: frame.event.timestamp + jump },
          };
    }),
  };
};
