export const playerClock = (ms: number): string => {
  const seconds = Math.trunc(ms / 1000);
  const whole = Math.abs(seconds);
  const minutes = Math.floor(whole / 60);
  return `${seconds < 0 ? "-" : ""}${minutes}:${String(whole % 60).padStart(2, "0")}`;
};
