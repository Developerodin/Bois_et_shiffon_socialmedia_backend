import { afterEach, expect, it, vi } from "vitest";
import { linkedinEnabled } from "@/server/integrations/linkedin-api";

afterEach(() => vi.unstubAllEnvs());

it("LinkedIn is on unless LINKEDIN_ENABLED is false", () => {
  for (const [value, on] of [["", true], ["true", true], ["force", true], ["false", false]] as const) {
    vi.stubEnv("LINKEDIN_ENABLED", value);
    expect(linkedinEnabled(), value).toBe(on);
  }
  vi.stubEnv("LINKEDIN_ENABLED", undefined);
  expect(linkedinEnabled()).toBe(true);
});
