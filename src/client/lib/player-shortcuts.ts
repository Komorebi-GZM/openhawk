import { useEffect, useRef } from "react";

const TYPING = "input, textarea, select, [contenteditable]";
const PRESSABLE = `${TYPING}, button, a, [role="radio"]`;
const ARROWED = `${TYPING}, [role="radio"]`;
const OPEN_OVERLAY =
  '[data-slot="dialog-content"], [data-slot="select-content"]';

type Shortcut = "toggle" | "back" | "forward" | "fullscreen";

const inside = (target: EventTarget | null, selector: string): boolean =>
  target instanceof Element && target.closest(selector) !== null;

const shortcutOf = (event: KeyboardEvent): Shortcut | null => {
  if (
    event.defaultPrevented ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    document.querySelector(OPEN_OVERLAY) !== null
  ) {
    return null;
  }
  const { key, target } = event;
  if (key === " ") {
    return event.repeat || inside(target, PRESSABLE) ? null : "toggle";
  }
  if (key === "ArrowLeft" || key === "ArrowRight") {
    if (inside(target, ARROWED)) {
      return null;
    }
    return key === "ArrowLeft" ? "back" : "forward";
  }
  if (key === "f" || key === "F") {
    return event.repeat || inside(target, TYPING) ? null : "fullscreen";
  }
  return null;
};

export const useShortcuts = (on: (shortcut: Shortcut) => void) => {
  const latest = useRef(on);
  useEffect(() => {
    latest.current = on;
  });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const shortcut = shortcutOf(event);
      if (shortcut !== null) {
        event.preventDefault();
        latest.current(shortcut);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, []);
};
