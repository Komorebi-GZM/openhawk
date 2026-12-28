import { useRouter } from "@tanstack/react-router";
import { useEffect, useRef } from "react";

export const PRELOAD_DELAY_MS = 50;

type Router = ReturnType<typeof useRouter>;

export type Preload = (router: Router) => Promise<unknown>;

export interface Intent {
  readonly onMouseEnter: () => void;
  readonly onFocus: () => void;
  readonly onMouseLeave: () => void;
  readonly onBlur: () => void;
  readonly onTouchStart: () => void;
}

export const usePreloadIntentOf = <Value>(
  preloadWith: (router: Router, value: Value) => Promise<unknown>,
) => {
  const router = useRouter();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const cancel = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  };
  const preload = (value: Value) => {
    if (router.options.defaultPreload === "intent") {
      void preloadWith(router, value);
    }
  };
  const intend = (value: Value) => {
    timer.current ??= setTimeout(() => {
      timer.current = undefined;
      preload(value);
    }, PRELOAD_DELAY_MS);
  };
  useEffect(() => {
    const pending = timer;
    return () => {
      clearTimeout(pending.current);
    };
  }, []);
  return (value: Value): Intent => ({
    onMouseEnter: () => {
      intend(value);
    },
    onFocus: () => {
      intend(value);
    },
    onMouseLeave: cancel,
    onBlur: cancel,
    onTouchStart: () => {
      preload(value);
    },
  });
};

export const usePreloadIntent = (preloadWith: Preload): Intent =>
  usePreloadIntentOf<void>(preloadWith)();
