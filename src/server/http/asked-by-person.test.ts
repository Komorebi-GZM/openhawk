import { expect, it } from "@effect/vitest";

import { askedByPerson } from "./asked-by-person.ts";

const asked = (destination: string, mode: string, accept: string) =>
  askedByPerson(
    new Request("https://openhawk.test/api/users/@me", {
      headers: {
        "sec-fetch-dest": destination,
        "sec-fetch-mode": mode,
        accept,
      },
    }),
  );

it("takes the signed-in person from an opened page and from the app's own calls", () => {
  expect(asked("document", "navigate", "text/html,*/*;q=0.8")).toBe(true);
  expect(asked("empty", "cors", "application/json")).toBe(true);
  expect(askedByPerson(new Request("https://openhawk.test/api/"))).toBe(true);
});

it.each([
  ["image", "no-cors", "image/*,*/*;q=0.8"],
  ["style", "no-cors", "text/css,*/*;q=0.1"],
  ["font", "cors", "*/*"],
  ["video", "no-cors", "*/*"],
  ["iframe", "navigate", "text/html,*/*;q=0.8"],
  ["empty", "no-cors", "text/html,*/*;q=0.8"],
  ["empty", "cors", "*/*"],
  ["empty", "cors", "application/signed-exchange;v=b3;q=0.7,*/*;q=0.8"],
])(
  "doesn't take the signed-in person from a part of a page: %s, %s, %s",
  (destination, mode, accept) => {
    expect(asked(destination, mode, accept)).toBe(false);
  },
);
