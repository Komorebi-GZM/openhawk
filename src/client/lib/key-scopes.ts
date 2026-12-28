import type { SCOPE_OBJECTS } from "@/server/api/scope-objects";

export type ScopeLevel = "none" | "read" | "write";

type ScopeObject = (typeof SCOPE_OBJECTS)[number];

interface KeyScopeObject {
  readonly key: ScopeObject;
  readonly name: string;
  readonly levels: readonly ScopeLevel[];
  readonly organizationWide: boolean;
}

const READ_WRITE: readonly ScopeLevel[] = ["none", "read", "write"];
const READ_ONLY: readonly ScopeLevel[] = ["none", "read"];

const KEY_SCOPE_OBJECTS: readonly KeyScopeObject[] = [
  {
    key: "dashboard",
    name: "Dashboard",
    levels: READ_WRITE,
    organizationWide: false,
  },
  {
    key: "error_tracking",
    name: "Error tracking",
    levels: READ_WRITE,
    organizationWide: false,
  },
  { key: "group", name: "Group", levels: READ_ONLY, organizationWide: false },
  {
    key: "insight",
    name: "Insight",
    levels: READ_WRITE,
    organizationWide: false,
  },
  {
    key: "organization",
    name: "Organization",
    levels: READ_ONLY,
    organizationWide: true,
  },
  {
    key: "person",
    name: "Person",
    levels: READ_WRITE,
    organizationWide: false,
  },
  {
    key: "project",
    name: "Project",
    levels: READ_WRITE,
    organizationWide: false,
  },
  { key: "query", name: "Query", levels: READ_ONLY, organizationWide: false },
  {
    key: "session_recording",
    name: "Session recording",
    levels: READ_WRITE,
    organizationWide: false,
  },
  { key: "user", name: "User", levels: READ_ONLY, organizationWide: false },
];

export const keyScopeObjects = (
  projectScoped: boolean,
): readonly KeyScopeObject[] =>
  KEY_SCOPE_OBJECTS.filter(
    (object) => !projectScoped || !object.organizationWide,
  );

export const ALL_ACCESS = "*";

interface KeyScopePreset {
  readonly value: string;
  readonly label: string;
  readonly scopes: readonly string[];
}

export const KEY_SCOPE_PRESETS: readonly KeyScopePreset[] = [
  {
    value: "source_map_upload",
    label: "Source map upload",
    scopes: ["error_tracking:write"],
  },
  {
    value: "analytics",
    label: "Analytics queries",
    scopes: ["query:read"],
  },
  {
    value: "read_only_access",
    label: "Read-only access",
    scopes: keyScopeObjects(true).map(({ key }) => `${key}:read`),
  },
  { value: "all_access", label: "All access", scopes: [ALL_ACCESS] },
];

export const scopeLevel = (
  scopes: readonly string[],
  object: KeyScopeObject,
): ScopeLevel => {
  if (
    scopes.includes(`${object.key}:write`) &&
    object.levels.includes("write")
  ) {
    return "write";
  }
  return scopes.includes(`${object.key}:read`) ||
    scopes.includes(`${object.key}:write`)
    ? "read"
    : "none";
};

export const withScopeLevel = (
  scopes: readonly string[],
  object: string,
  level: ScopeLevel,
): readonly string[] => {
  const others = scopes.filter(
    (scope) => scope !== `${object}:read` && scope !== `${object}:write`,
  );
  return level === "none" ? others : [...others, `${object}:${level}`];
};

export const presetOf = (
  scopes: readonly string[],
): KeyScopePreset | undefined =>
  KEY_SCOPE_PRESETS.find(
    (preset) =>
      preset.scopes.length === scopes.length &&
      preset.scopes.every((scope) => scopes.includes(scope)),
  );
