import { afterEach, describe, expect, it, vi } from "vitest";
import { pinterestApi } from "@/server/integrations/pinterest-api";

afterEach(() => vi.unstubAllEnvs());

describe("pinterestApi", () => {
  it("defaults to production", () => {
    vi.stubEnv("PINTEREST_API_BASE", "");
    expect(pinterestApi()).toBe("https://api.pinterest.com/v5");
  });

  it.each([
    ["https://api.pinterest.com/v5", "https://api.pinterest.com/v5"],
    ["https://api-sandbox.pinterest.com/v5", "https://api-sandbox.pinterest.com/v5"],
    ["https://api-sandbox.pinterest.com/v5/", "https://api-sandbox.pinterest.com/v5"],
    ["  https://API-SANDBOX.pinterest.com/v5 ", "https://api-sandbox.pinterest.com/v5"],
  ])("accepts %s", (value, base) => {
    vi.stubEnv("PINTEREST_API_BASE", value);
    expect(pinterestApi()).toBe(base);
  });

  it.each([
    "https://api.pinterest.com.evil.io/v5",
    "https://evil.io/api.pinterest.com/v5",
    "http://api.pinterest.com/v5",
    "https://api.pinterest.com/v4",
    "https://api.pinterest.com/v5/pins",
    "https://api.pinterest.com",
    "https://user:pw@api.pinterest.com/v5",
    "https://api.pinterest.com/v5?x=1",
    "https://api.pinterest.com:8443/v5",
    "api-sandbox.pinterest.com/v5",
    "sandbox",
  ])("refuses %s", (value) => {
    vi.stubEnv("PINTEREST_API_BASE", value);
    expect(() => pinterestApi()).toThrow(/PINTEREST_API_BASE must be/);
  });
});
