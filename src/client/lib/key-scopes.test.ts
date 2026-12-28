import { describe, expect, it } from "@effect/vitest";

import { keyScopeObjects, scopeLevel } from "./key-scopes";

const levelsOf = (scopes: readonly string[]) =>
  Object.fromEntries(
    keyScopeObjects(false)
      .map((object) => [object.name, scopeLevel(scopes, object)] as const)
      .filter(([, level]) => level !== "none"),
  );

describe("scopeLevel", () => {
  it("reads the level a key has on each object", () => {
    expect(
      levelsOf([
        "error_tracking:write",
        "session_recording:read",
        "organization:read",
      ]),
    ).toStrictEqual({
      "Error tracking": "write",
      "Session recording": "read",
      Organization: "read",
    });
  });

  it("reads write on a read-only object as the read it grants", () => {
    expect(levelsOf(["query:write", "user:write"])).toStrictEqual({
      Query: "read",
      User: "read",
    });
  });

  it("gives nothing for a scope it doesn't know", () => {
    expect(
      levelsOf(["feature_flag:read", "person:admin", "person"]),
    ).toStrictEqual({});
  });
});
