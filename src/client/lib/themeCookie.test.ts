import { runInNewContext } from "node:vm";

import { describe, expect, it } from "@effect/vitest";

import {
  readThemeCookie,
  readThemeCookieScript,
  themeCookieDomain,
  themeCookieString,
} from "./themeCookie";

describe("readThemeCookie", () => {
  it("reads the pick among other cookies", () => {
    expect(readThemeCookie("a=1; everyapp-theme=dark; b=2")).toBe("dark");
    expect(readThemeCookie("everyapp-theme=system")).toBe("system");
  });

  it("is null without the cookie, or with a value it doesn't know", () => {
    expect(readThemeCookie("")).toBeNull();
    expect(readThemeCookie("everyapp-theme=sepia")).toBeNull();
    expect(readThemeCookie("my-everyapp-theme=dark")).toBeNull();
  });

  it("agrees with the no-flash script", () => {
    const run = (cookie: string): unknown =>
      runInNewContext(`${readThemeCookieScript} p;`, { document: { cookie } });
    expect(run("a=1; everyapp-theme=light")).toBe("light");
    expect(run("my-everyapp-theme=dark")).toBeNull();
  });
});

describe("themeCookieDomain", () => {
  it("is the Gateway host on it and on its subdomains", () => {
    expect(themeCookieDomain("example.com", "example.com")).toBe("example.com");
    expect(themeCookieDomain("crm.example.com", "Example.com")).toBe(
      "example.com",
    );
    expect(themeCookieDomain("crm.localhost", "localhost")).toBe("localhost");
  });

  it("is null on any other host, or without a Gateway host", () => {
    expect(themeCookieDomain("crm.example.org", "example.com")).toBeNull();
    expect(themeCookieDomain("notexample.com", "example.com")).toBeNull();
    expect(themeCookieDomain("crm.example.com", null)).toBeNull();
  });
});

describe("themeCookieString", () => {
  it("shares the pick across the Gateway host for a year", () => {
    expect(themeCookieString("dark", "example.com", true)).toBe(
      "everyapp-theme=dark; Domain=example.com; Path=/; Max-Age=31536000; SameSite=Lax; Secure",
    );
    expect(themeCookieString("light", "example.localhost", false)).toBe(
      "everyapp-theme=light; Domain=example.localhost; Path=/; Max-Age=31536000; SameSite=Lax",
    );
  });

  it("leaves Domain off on a one-label host", () => {
    expect(themeCookieString("light", "localhost", false)).toBe(
      "everyapp-theme=light; Path=/; Max-Age=31536000; SameSite=Lax",
    );
  });
});
