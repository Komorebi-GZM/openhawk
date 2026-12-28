import { describe, expect, it } from "@effect/vitest";

import manifest from "../../../everyapp.config.ts";
import { LAKE_EVENTS } from "./events-table.ts";

describe("events table", () => {
  it("is the table the pipeline sink is configured to write", () => {
    const [pipeline] = manifest.resources.pipelines;
    expect(LAKE_EVENTS).toBe("openhawk.events_v1");
    expect(`${pipeline.namespace}.${pipeline.table}`).toBe(LAKE_EVENTS);
  });
});
