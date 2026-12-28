import { describe, expect, it } from "@effect/vitest";

import { identityOf, lastSeenOf, propertyRows } from "./persons.ts";

const UUID = "0193f1b2-7c4e-7a10-8000-000000000001";
const DEVICE = "0193f1b2-7c4e-7a10-8a3c-5d2e1f0b9c47";

describe("person view", () => {
  it("titles a person by the server's name, keeps the other name for the meta line", () => {
    expect(
      identityOf({
        uuid: UUID,
        name: "noah@example.com",
        distinct_ids: ["cus_noah"],
        properties: { email: "noah@example.com", name: "Noah Fields" },
      }),
    ).toEqual({
      title: "noah@example.com",
      alias: "Noah Fields",
      anonymous: false,
    });
  });

  it("does not repeat the email when it is the title", () => {
    expect(
      identityOf({
        uuid: UUID,
        name: "ada@example.com",
        distinct_ids: ["cus_ada"],
        properties: { email: "ada@example.com", name: "  " },
      }),
    ).toEqual({ title: "ada@example.com", alias: "", anonymous: false });
  });

  it("marks a person known only by a device ID as anonymous", () => {
    const person = {
      uuid: UUID,
      name: DEVICE,
      distinct_ids: [DEVICE],
      properties: { $browser: "Chrome", email: "" },
    };
    const shown = { title: DEVICE, alias: "", anonymous: true };
    expect(identityOf(person)).toEqual(shown);
    expect(identityOf({ ...person, is_identified: false })).toEqual(shown);
    expect(identityOf({ ...person, name: "" }).title).toBe(UUID);
  });

  it("shows an identified person's distinct ID without calling them anonymous", () => {
    const person = {
      uuid: UUID,
      name: "cus_noah",
      distinct_ids: ["cus_noah", DEVICE],
      properties: {},
    };
    const shown = { title: "cus_noah", alias: "", anonymous: false };
    expect(identityOf(person)).toEqual(shown);
    expect(identityOf({ ...person, is_identified: true })).toEqual(shown);
    expect(
      identityOf({
        ...person,
        name: DEVICE,
        distinct_ids: [DEVICE],
        is_identified: true,
      }).anonymous,
    ).toBe(false);
  });

  it("never shows a last seen time before the first seen time", () => {
    const created = "2026-12-18T10:40:12.000Z";
    expect(
      lastSeenOf({
        created_at: created,
        last_seen_at: "2026-12-18T10:00:00.000Z",
      }),
    ).toBe(created);
    expect(lastSeenOf({ created_at: created, last_seen_at: null })).toBe(
      created,
    );
    expect(
      lastSeenOf({
        created_at: created,
        last_seen_at: "2026-12-18T12:00:00.000Z",
      }),
    ).toBe("2026-12-18T12:00:00.000Z");
  });

  it("lists custom keys before built-in keys and hides empty values", () => {
    const properties = {
      $os: "Mac OS X",
      utm_source: "",
      email: "noah@example.com",
      $initial_gclid: null,
      plan: "pro",
      tags: [],
      $set_once_meta: {},
      zero: 0,
      off: false,
    };
    expect(propertyRows(properties)).toEqual([
      ["email", "noah@example.com"],
      ["off", false],
      ["plan", "pro"],
      ["zero", 0],
      ["$os", "Mac OS X"],
    ]);
  });
});
