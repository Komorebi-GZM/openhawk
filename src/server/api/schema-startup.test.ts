import { describe, expect, it } from "@effect/vitest";
import type * as HttpApi from "effect/http-api";
import { vi } from "vitest";

const fromApi = vi.hoisted(() => ({ calls: 0 }));

vi.mock("effect/http-api", async (importOriginal) => {
  const original = await importOriginal<typeof HttpApi>();
  return {
    ...original,
    OpenApi: {
      ...original.OpenApi,
      fromApi: (...args: Parameters<typeof original.OpenApi.fromApi>) => {
        fromApi.calls += 1;
        return original.OpenApi.fromApi(...args);
      },
    },
  };
});

describe("the OpenAPI document", () => {
  it("is not built when the Worker loads, and is built once", async () => {
    const { openApiDocument } = await import("./schema.ts");
    expect(fromApi.calls).toBe(0);
    const first = openApiDocument();
    expect(openApiDocument()).toBe(first);
    expect(fromApi.calls).toBe(1);
    expect(Object.keys(first.paths).length).toBeGreaterThan(0);
  });
});
