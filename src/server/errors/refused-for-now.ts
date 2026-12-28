export const MAX_FRAMES_PER_BATCH = 4000;
export const LATE = "Symbolication took longer than";
export const UNREADABLE = "The uploaded symbol set couldn't be read";
export const TOO_MANY_FRAMES = `A batch resolves at most ${MAX_FRAMES_PER_BATCH} frames`;

export const isRefusedForNow = (failure: unknown): boolean =>
  typeof failure === "string" &&
  [LATE, UNREADABLE, TOO_MANY_FRAMES].some((text) => failure.startsWith(text));
