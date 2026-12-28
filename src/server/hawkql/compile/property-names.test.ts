import { Result } from "effect";
import { expect, it } from "vitest";

import { propertyNames } from "./property-names.ts";

const namesIn = (text: string, values: Readonly<Record<string, string>> = {}) =>
  Result.getOrThrow(propertyNames(text, { values }));

it.each([
  "select properties.price from events",
  "select properties['price'] from events",
  "select e.properties.price from events e",
  'select properties."price" from events',
  "select count() from events group by properties.price",
  "select x from (select properties.price as x from events)",
  "with t as (select properties.price as x from events) select x from t",
  "select 1 from events a join events b on a.properties.price = b.uuid",
  "select 1 from events where uuid in (select properties.price from events)",
  "select 1 from events union all select properties.price from events",
  "select sum(1) over (partition by properties.price) from events",
])("finds the property in %s", (text) => {
  expect(namesIn(text)).toContain("price");
});

it("finds a property that a value names", () => {
  expect(
    namesIn("select properties[{name}] from events", { name: "my price" }),
  ).toContain("my price");
});
