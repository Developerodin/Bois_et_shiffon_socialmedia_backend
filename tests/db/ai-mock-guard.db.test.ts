import { describe, expect, it } from "vitest";
import { aiProviderName } from "@/server/ai/provider";

describe("database tests never reach the real model", () => {
  it("runs on the mock provider", () => {
    expect(aiProviderName()).toBe("mock");
  });
});
