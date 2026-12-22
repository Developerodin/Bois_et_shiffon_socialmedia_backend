import { afterEach, describe, expect, it, vi } from "vitest";
import { businessApis } from "@/server/integrations/google-business-api";

afterEach(() => vi.unstubAllEnvs());

const GOOGLE = {
  v4: "https://mybusiness.googleapis.com/v4",
  info: "https://mybusinessbusinessinformation.googleapis.com/v1",
  performance: "https://businessprofileperformance.googleapis.com/v1",
};

describe("businessApis", () => {
  it("is Google's three hosts by default, and in production with Google's own origin", () => {
    vi.stubEnv("GOOGLE_BUSINESS_API_BASE", "");
    expect(businessApis()).toEqual(GOOGLE);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("GOOGLE_BUSINESS_API_BASE", "https://mybusiness.googleapis.com/");
    expect(businessApis()).toEqual(GOOGLE);
  });

  it("refuses a local mock or any other host in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    for (const bad of ["http://127.0.0.1:4520", "http://localhost:4520", "https://evil.test", "http://mybusiness.googleapis.com"]) {
      vi.stubEnv("GOOGLE_BUSINESS_API_BASE", bad);
      expect(() => businessApis(), bad).toThrow(/GOOGLE_BUSINESS_API_BASE/);
    }
  });

  it("outside production puts all three on a local mock, never off localhost or with a path, query or credentials", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("GOOGLE_BUSINESS_API_BASE", "http://127.0.0.1:4520/");
    expect(businessApis()).toEqual({ v4: "http://127.0.0.1:4520/v4", info: "http://127.0.0.1:4520/info/v1", performance: "http://127.0.0.1:4520/performance/v1" });
    for (const bad of ["http://u:p@127.0.0.1:4520", "http://127.0.0.1:4520/?x=1", "http://127.0.0.1:4520/#f", "http://127.0.0.1:4520/v4", "https://127.0.0.1.evil.test", "http://10.0.0.1:4520", "not a url"]) {
      vi.stubEnv("GOOGLE_BUSINESS_API_BASE", bad);
      expect(() => businessApis(), bad).toThrow(/GOOGLE_BUSINESS_API_BASE/);
    }
  });
});
