import { describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ limit: vi.fn() }));
vi.mock("@/server/auth/rate-limit", () => ({ hitRateLimit: m.limit }));

import { GoogleAdsStop } from "@/server/data/google-ads";
import { META_RUNNING, MetaReadError } from "@/server/data/meta-ads";
import { campaignRefOf } from "@/server/data/sources";
import { readKey } from "@/server/db/read-cache";
import { AdsPickerError, adsProblem, brandReadLimit, googleReadError, metaReadError } from "@/server/integrations/ads-picker";
import { GOOGLE_ADS_NOT_SET_UP, ProviderError } from "@/server/integrations/providers";
import { ReconnectNeeded } from "@/server/services/connections";
import { AD_PLATFORMS } from "@/shared";

/** The helpers the targeting read shares with the ads days route, the Meta breakdown and the pickers. */
const q = (s: string) => new URLSearchParams(s);
const caught = (f: () => never) => {
  try {
    f();
  } catch (e) {
    return e;
  }
  throw new Error("did not throw");
};

describe("campaignRefOf", () => {
  it("takes all three ids, a known platform and the AD_ID shape", () => {
    expect(campaignRefOf(q("platform=META&accountId=act_1&campaignId=c-1"))).toEqual({ platform: "META", accountId: "act_1", campaignId: "c-1" });
    expect(campaignRefOf(q("platform=GOOGLE&accountId=1234567890&campaignId=111"))).toEqual({ platform: "GOOGLE", accountId: "1234567890", campaignId: "111" });
  });

  it.each([
    "", "platform=META", "platform=META&accountId=act_1", "accountId=act_1&campaignId=c", "platform=TIKTOK&accountId=act_1&campaignId=c",
    "platform=meta&accountId=act_1&campaignId=c", `platform=META&accountId=act_1&campaignId=${"x".repeat(65)}`, "platform=META&accountId=act%201&campaignId=c",
    "platform=META&accountId=&campaignId=c",
  ])("%s is null", (s) => {
    expect(campaignRefOf(q(s))).toBeNull();
  });
});

describe("metaReadError", () => {
  it.each([
    ["permission", 409, "This Meta login can't read the ad account any more. Reconnect Meta Ads."],
    ["rate_limited", 503, "Meta is busy. Try again in a few minutes."],
    ["failed", 502, "Meta didn't answer. Try again in a minute."],
    ["capped", 502, "Meta didn't answer. Try again in a minute."],
  ] as const)("%s is %i with fixed text", (reason, status, message) => {
    expect(caught(() => metaReadError(new MetaReadError(reason)))).toMatchObject({ status, message });
  });

  it("reconnect asks to reconnect", () => {
    expect(caught(() => metaReadError(new MetaReadError("reconnect")))).toBeInstanceOf(ReconnectNeeded);
  });
});

describe("googleReadError", () => {
  it.each([
    [new GoogleAdsStop("permission", { disabled: true }, "authorizationError.CUSTOMER_NOT_ENABLED"), 409, "This ad account is disabled in Google Ads."],
    [new GoogleAdsStop("permission", {}, "authorizationError.USER_PERMISSION_DENIED"), 409, "This Google login can't read the ad account any more."],
    [new GoogleAdsStop("permission", { projectNotApproved: true }, "authorizationError.CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION"), 503, GOOGLE_ADS_NOT_SET_UP],
    [new GoogleAdsStop("rate_limited", {}, "quotaError.RESOURCE_EXHAUSTED"), 503, "Google is busy. Try again in a few minutes."],
    [new GoogleAdsStop("failed", {}, "deadline"), 502, "Google didn't answer. Try again in a minute."],
    [new GoogleAdsStop("capped"), 502, "Google didn't answer. Try again in a minute."],
  ])("%o gives its fixed text, with no id or Google code in the body", async (stop, status, message) => {
    const e = caught(() => googleReadError(stop));
    expect(e).toBeInstanceOf(AdsPickerError);
    expect(e).toMatchObject({ status, message });
    const body = await adsProblem(e, AD_PLATFORMS.GOOGLE).text();
    expect(body).not.toMatch(/\d{10}/);
    expect(body).not.toContain(stop.code ?? "authorizationError");
  });

  it("reconnect asks to reconnect", () => {
    expect(caught(() => googleReadError(new GoogleAdsStop("reconnect")))).toBeInstanceOf(ReconnectNeeded);
  });
});

it("adsProblem: an access that couldn't be renewed just now is 502 in our words, never reconnect", async () => {
  const res = adsProblem(new ProviderError("The account's access couldn't be renewed just now"), { label: "Google Ads", slug: "google-ads" });
  expect(res.status).toBe(502);
  expect(await res.json()).toMatchObject({ detail: "Google Ads didn't answer. Try again in a minute." });
});

describe("brandReadLimit", () => {
  it("keeps its old text, or says the one it is given", async () => {
    m.limit.mockResolvedValue({ allowed: false, count: 61 });
    await expect(brandReadLimit("k", "Meta")).rejects.toMatchObject({ status: 429, message: "Meta has been asked for many date ranges. Try again in an hour." });
    await expect(brandReadLimit("k", "Meta", "Meta has been asked too often for targeting. Try again in an hour.")).rejects.toMatchObject({ status: 429, message: "Meta has been asked too often for targeting. Try again in an hour." });
    m.limit.mockResolvedValue({ allowed: true, count: 1 });
    await expect(brandReadLimit("k", "Meta", "x")).resolves.toBeUndefined();
  });
});

describe("shared names", () => {
  it("META_RUNNING holds Meta's switched-on statuses", () => {
    expect([...META_RUNNING].sort()).toEqual(["ACTIVE", "IN_PROCESS", "WITH_ISSUES"]);
  });

  it("targeting keys start with the brand", () => {
    expect(readKey.adsTargeting("b1", "GOOGLE", "1234567890")).toBe("read:ads-targeting:b1:GOOGLE:1234567890");
    expect(readKey.adsTargetingTooLarge("b1", "META", "act_1")).toBe("read:ads-targeting-too-large:b1:META:act_1");
    expect(readKey.googleGeo("2250")).toBe("read:google-geo:2250");
  });
});
