import { spawn, type ChildProcess } from "node:child_process";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { fetchGoogleAdWindow, fetchGoogleCampaigns } from "@/server/data/google-ads";

/**
 * The local stand-in (scripts/mock-google-ads.mjs) answers the real client's queries. The campaign list matters most:
 * answered with no rows it would be a complete read, which marks every campaign of the account removed.
 */
const access = { current: async () => "t", renew: async () => "t" };
const TARGET = { customerId: "1234567890", loginCustomerId: null };
let mock: ChildProcess;

beforeAll(async () => {
  mock = spawn(process.execPath, ["scripts/mock-google-ads.mjs", "0"], { stdio: ["ignore", "pipe", "inherit"] });
  const line = await new Promise<string>((resolve, reject) => {
    mock.stdout!.once("data", (d) => resolve(String(d)));
    mock.once("exit", (code) => reject(new Error(`the mock exited with ${code}`)));
  });
  vi.stubEnv("GOOGLE_ADS_API_BASE", /http:\S+/.exec(line)![0]);
});
afterAll(() => {
  mock?.kill();
  vi.unstubAllEnvs();
});

it("the campaign list comes back whole, and holds every campaign the spend rows name", async () => {
  const { campaigns } = await fetchGoogleCampaigns(access, TARGET, "Europe/Paris");
  expect(campaigns!.map((c) => [c.campaignId, c.status, c.deliveryStatus])).toEqual([
    ["111", "ACTIVE", "ELIGIBLE"], ["222", "ACTIVE", "LIMITED"], ["333", "PAUSED", "PAUSED"], ["444", "ACTIVE", "NOT_ELIGIBLE"],
  ]);
  const spent = await fetchGoogleAdWindow(access, TARGET, "2026-12-01", "2026-12-02");
  expect(spent.days.map((d) => d.campaigns.map((c) => c.campaignId))).toEqual([["111", "222"], ["111", "222"]]);
});
