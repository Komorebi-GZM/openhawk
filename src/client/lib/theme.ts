import { useRouterState } from "@tanstack/react-router";
import { Effect, Option } from "effect";
import { KeyValueStore } from "effect/persistence";
import * as React from "react";

import { fromBrowserStorage } from "@/client/lib/browser-storage";
import {
  readThemeCookie,
  readThemeCookieScript,
  type ThemePreference,
  writeThemeCookie,
} from "@/client/lib/themeCookie";

export type { ThemePreference };

const LIGHT_THEME_NAME = "openhawk";
const DARK_THEME_NAME = "openhawk-dark";

const THEME_STORAGE_KEY = "theme-preference";
const THEME_CHANGE_EVENT = "theme-preference-change";

let unsavedThemePreference: ThemePreference | null = null;

export const storedThemePreference: Effect.Effect<
  ThemePreference,
  never,
  KeyValueStore.KeyValueStore
> = KeyValueStore.KeyValueStore.use((store) =>
  store.get(THEME_STORAGE_KEY),
).pipe(
  Effect.map((stored): ThemePreference =>
    stored === "light" || stored === "dark" ? stored : "system",
  ),
  Effect.orElseSucceed((): ThemePreference => "system"),
);

export const saveThemePreference = (
  themePreference: ThemePreference,
): Effect.Effect<ThemePreference | null, never, KeyValueStore.KeyValueStore> =>
  KeyValueStore.KeyValueStore.use((store) =>
    themePreference === "system"
      ? store.remove(THEME_STORAGE_KEY)
      : store.set(THEME_STORAGE_KEY, themePreference),
  ).pipe(
    Effect.match({
      onFailure: () => themePreference,
      onSuccess: () => null,
    }),
  );

function readThemePreference(): ThemePreference {
  if (typeof window === "undefined") {
    return "system";
  }
  if (unsavedThemePreference) {
    return unsavedThemePreference;
  }

  const shared = readThemeCookie(document.cookie);
  if (shared) {
    return shared;
  }
  return fromBrowserStorage(storedThemePreference);
}

const hostnameOf = Option.liftThrowable((url: string) => new URL(url).hostname);

function useGatewayHostname(): string | null {
  const gatewayUrl = useRouterState({
    select: (state) => {
      const root = state.matches[0]?.loaderData;
      return root && "gatewayUrl" in root ? root.gatewayUrl : null;
    },
  });
  if (!gatewayUrl) return null;
  return Option.getOrNull(hostnameOf(gatewayUrl));
}

function writeThemePreference(
  themePreference: ThemePreference,
  gatewayHostname: string | null,
) {
  writeThemeCookie(themePreference, gatewayHostname);
  unsavedThemePreference = fromBrowserStorage(
    saveThemePreference(themePreference),
  );
}

function resolveThemeName(themePreference: ThemePreference): string {
  if (themePreference === "light") return LIGHT_THEME_NAME;
  if (themePreference === "dark") return DARK_THEME_NAME;

  if (
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  ) {
    return DARK_THEME_NAME;
  }
  return LIGHT_THEME_NAME;
}

function applyThemePreference(themePreference: ThemePreference) {
  if (typeof document === "undefined") {
    return;
  }

  document.documentElement.setAttribute(
    "data-theme",
    resolveThemeName(themePreference),
  );
}

function subscribeToThemePreference(onStoreChange: () => void) {
  if (typeof window === "undefined") {
    return () => {};
  }

  const handleThemeChange = () => {
    onStoreChange();
  };

  const handleStorage = (event: StorageEvent) => {
    if (event.key && event.key !== THEME_STORAGE_KEY) {
      return;
    }

    onStoreChange();
  };

  const handleVisibility = () => {
    if (document.visibilityState === "visible") {
      onStoreChange();
    }
  };

  const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
  const handleMediaChange = () => {
    applyThemePreference(readThemePreference());
    onStoreChange();
  };

  window.addEventListener(THEME_CHANGE_EVENT, handleThemeChange);
  window.addEventListener("storage", handleStorage);
  document.addEventListener("visibilitychange", handleVisibility);
  mediaQuery.addEventListener("change", handleMediaChange);

  return () => {
    window.removeEventListener(THEME_CHANGE_EVENT, handleThemeChange);
    window.removeEventListener("storage", handleStorage);
    document.removeEventListener("visibilitychange", handleVisibility);
    mediaQuery.removeEventListener("change", handleMediaChange);
  };
}

export function useThemePreference() {
  const themePreference = React.useSyncExternalStore<ThemePreference>(
    subscribeToThemePreference,
    readThemePreference,
    () => "system",
  );
  const gatewayHostname = useGatewayHostname();

  React.useEffect(() => {
    applyThemePreference(themePreference);
  }, [themePreference]);

  const setThemePreference = React.useCallback(
    (nextThemePreference: ThemePreference) => {
      writeThemePreference(nextThemePreference, gatewayHostname);
      applyThemePreference(nextThemePreference);
      window.dispatchEvent(new Event(THEME_CHANGE_EVENT));
    },
    [gatewayHostname],
  );

  return { themePreference, setThemePreference };
}

export const themePreferenceInitScript = `(() => {
  try {
    ${readThemeCookieScript}
    if (!p) p = window.localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)});
    var t;
    if (p === "light") t = ${JSON.stringify(LIGHT_THEME_NAME)};
    else if (p === "dark") t = ${JSON.stringify(DARK_THEME_NAME)};
    else t = window.matchMedia("(prefers-color-scheme: dark)").matches ? ${JSON.stringify(DARK_THEME_NAME)} : ${JSON.stringify(LIGHT_THEME_NAME)};
    document.documentElement.setAttribute("data-theme", t);
  } catch {
    document.documentElement.setAttribute("data-theme", ${JSON.stringify(LIGHT_THEME_NAME)});
  }
})();`;
