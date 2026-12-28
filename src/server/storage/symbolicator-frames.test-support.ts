export const failuresOf = (frames: readonly unknown[]): string[] =>
  frames.flatMap((frame) =>
    typeof frame === "object" &&
    frame !== null &&
    "resolve_failure" in frame &&
    typeof frame.resolve_failure === "string"
      ? [frame.resolve_failure]
      : [],
  );

export const unresolved = (frames: readonly unknown[]) =>
  frames.filter(
    (frame) =>
      typeof frame === "object" && frame !== null && !("resolved" in frame),
  );
