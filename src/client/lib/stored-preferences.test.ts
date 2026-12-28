import { runInNewContext } from "node:vm";

import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { KeyValueStore } from "effect/persistence";

import {
  fromBrowserStorage,
  storageLayer,
  unavailableStorage,
} from "./browser-storage.ts";
import { lastProject, saveLastProject } from "./last-project.ts";
import {
  saveThemePreference,
  storedThemePreference,
  themePreferenceInitScript,
} from "./theme.ts";

const storage = (entries: Record<string, string>): Storage => {
  const items = new Map(Object.entries(entries));
  return {
    get length() {
      return items.size;
    },
    key: (index) => [...items.keys()][index] ?? null,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      items.set(key, value);
    },
    removeItem: (key) => {
      items.delete(key);
    },
    clear: () => {
      items.clear();
    },
  };
};

const themeOf = (options: {
  readonly cookie: string;
  readonly stored: Storage;
  readonly dark: boolean;
}): unknown => {
  const attributes = new Map<string, string>();
  runInNewContext(themePreferenceInitScript, {
    document: {
      cookie: options.cookie,
      documentElement: {
        setAttribute: (name: string, value: string) => {
          attributes.set(name, value);
        },
      },
    },
    window: {
      localStorage: options.stored,
      matchMedia: () => ({ matches: options.dark }),
    },
  });
  return attributes.get("data-theme");
};

describe("stored preferences", () => {
  it.effect(
    "paint a saved theme on the next visit, and follow the system once it is cleared",
    () =>
      Effect.gen(function* paintsSaved() {
        const backing = storage({});
        const layer = storageLayer(() => backing);
        expect(
          yield* saveThemePreference("dark").pipe(Effect.provide(layer)),
        ).toBeNull();
        expect(themeOf({ cookie: "", stored: backing, dark: false })).toBe(
          "openhawk-dark",
        );
        expect(yield* storedThemePreference.pipe(Effect.provide(layer))).toBe(
          "dark",
        );
        expect(
          yield* saveThemePreference("system").pipe(Effect.provide(layer)),
        ).toBeNull();
        expect(themeOf({ cookie: "", stored: backing, dark: false })).toBe(
          "openhawk",
        );
        expect(themeOf({ cookie: "", stored: backing, dark: true })).toBe(
          "openhawk-dark",
        );
        expect(yield* storedThemePreference.pipe(Effect.provide(layer))).toBe(
          "system",
        );
      }),
  );

  it.effect.each(["sepia", ""])(
    "read an unknown theme %j as the system one",
    (stored) =>
      Effect.gen(function* readsSystem() {
        expect(yield* storedThemePreference).toBe("system");
      }).pipe(
        Effect.provide(
          storageLayer(() => storage({ "theme-preference": stored })),
        ),
      ),
  );

  it.effect.each([
    ["7", 7],
    ["0", null],
    ["-3", null],
    ["2.5", null],
    ["abc", null],
  ] as const)("read the last project %j as %j", ([stored, expected]) =>
    Effect.gen(function* readsProject() {
      expect(yield* lastProject).toBe(expected);
    }).pipe(
      Effect.provide(
        storageLayer(() => storage({ "openhawk-project": stored })),
      ),
    ),
  );

  it.effect("remember the last project", () =>
    Effect.gen(function* remembers() {
      yield* saveLastProject(12);
      expect(yield* lastProject).toBe(12);
      yield* saveLastProject(4);
      expect(yield* lastProject).toBe(4);
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
  );

  it.effect.each([
    ["the server, which has no storage", (): Storage | undefined => undefined],
    [
      "a page whose storage is blocked",
      (): Storage | undefined => {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    ],
  ] as const)("fall back on %s", ([, open]) =>
    Effect.gen(function* fallsBack() {
      expect(yield* lastProject).toBeNull();
      yield* saveLastProject(3);
      expect(yield* storedThemePreference).toBe("system");
      expect(yield* saveThemePreference("light")).toBe("light");
    }).pipe(Effect.provide(storageLayer(open))),
  );

  it.effect("read nothing on the server, which has no window", () =>
    Effect.sync(() => {
      expect(fromBrowserStorage(lastProject)).toBeNull();
      expect(fromBrowserStorage(storedThemePreference)).toBe("system");
      expect(fromBrowserStorage(saveThemePreference("dark"))).toBe("dark");
    }),
  );

  it.effect("fall back when every storage call fails", () =>
    Effect.gen(function* fails() {
      expect(yield* lastProject).toBeNull();
      expect(yield* storedThemePreference).toBe("system");
      expect(yield* saveThemePreference("dark")).toBe("dark");
    }).pipe(Effect.provide(unavailableStorage)),
  );
});

describe("first-paint theme script", () => {
  it.effect.each([
    [{ cookie: "", stored: "dark", dark: false }, "openhawk-dark"],
    [{ cookie: "", stored: "light", dark: true }, "openhawk"],
    [{ cookie: "", stored: null, dark: true }, "openhawk-dark"],
    [{ cookie: "", stored: null, dark: false }, "openhawk"],
    [
      { cookie: "everyapp-theme=light", stored: "dark", dark: true },
      "openhawk",
    ],
  ] as const)("picks the theme for %j", ([{ stored, ...rest }, expected]) =>
    Effect.sync(() => {
      expect(
        themeOf({
          ...rest,
          stored: storage(
            stored === null ? {} : { "theme-preference": stored },
          ),
        }),
      ).toBe(expected);
    }),
  );
});
