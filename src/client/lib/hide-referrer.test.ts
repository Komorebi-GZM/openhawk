import { describe, expect, it } from "@effect/vitest";

import { byWindow, parseBlock } from "@/client/api/recordings";

const line = (
  windowId: string,
  type: number,
  timestamp: number,
  data: unknown,
) => JSON.stringify([windowId, { type, timestamp, data }]);

const text = (id: number, textContent: string) => ({
  type: 3,
  id,
  textContent,
});

describe("a recorded page's referrer settings", () => {
  it("takes out a referrer name that a change to an element gives it", () => {
    const change = { id: 7, tagName: "div", attributes: { name: "referrer" } };
    const [first] = parseBlock(
      line("a", 3, 1, { source: 0, attributes: [change] }),
    );
    expect(first?.event.data).toEqual({
      source: 0,
      attributes: [{ ...change, attributes: {} }],
    });
  });

  it.each([
    ["a setting between them", 'url("a" referrer-po', "licy(origin))"],
    ["an empty part", "licy(origin))} b { color: red", ""],
    ["a part that starts with x", "a { top: 0p", "x }"],
  ])("joins a stylesheet's parts when they have %s", (_name, ...parts) => {
    const [first] = parseBlock(
      line("a", 2, 1, {
        node: {
          tagName: "style",
          attributes: { _cssText: parts.join("/* rr_split */") },
        },
      }),
    );
    expect(JSON.stringify(first?.event.data)).not.toContain("rr_split");
    expect(JSON.stringify(first?.event.data)).not.toContain("referrer-policy");
  });

  it("keeps a stylesheet's parts, and pages' own text, as they were sent", () => {
    const parts = "a { top: 0 }/* rr_split */b { top: 0 }";
    const page = (tagName: string) => ({
      node: {
        type: 2,
        id: 1,
        tagName,
        attributes: { _cssText: parts },
        childNodes: [text(2, "Cart")],
      },
    });
    const change = { source: 0, texts: [{ id: 2, value: "Paid" }] };
    const [tab] = byWindow(
      parseBlock(
        [
          line("a", 2, 1, page("style")),
          line("a", 2, 2, page("p")),
          line("a", 3, 3, change),
        ].join("\n"),
      ),
    );
    expect(tab?.events[0]?.data).toMatchObject({
      node: { attributes: { _cssText: parts } },
    });
    expect(tab?.events.slice(1).map(({ data }) => data)).toEqual([
      page("p"),
      change,
    ]);
  });
});
