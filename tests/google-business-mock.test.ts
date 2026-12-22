import { spawn, type ChildProcess } from "node:child_process";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { fetchDailyMetrics, fetchReviewPage } from "@/server/data/google-business";

/** The local stand-in (scripts/mock-google-business.mjs) answers the sync client's calls: two review pages, the numbers. */
const access = { current: async () => "t", renew: async () => "t" };
const LOC = "accounts/1/locations/2";
let mock: ChildProcess;
let base: string;

beforeAll(async () => {
  mock = spawn(process.execPath, ["scripts/mock-google-business.mjs", "0"], { stdio: ["ignore", "pipe", "inherit"] });
  const line = await new Promise<string>((resolve, reject) => {
    mock.stdout!.once("data", (d) => resolve(String(d)));
    mock.once("exit", (code) => reject(new Error(`the mock exited with ${code}`)));
  });
  base = /http:\S+/.exec(line)![0];
  vi.stubEnv("GOOGLE_BUSINESS_API_BASE", base);
});
afterAll(() => {
  mock?.kill();
  vi.unstubAllEnvs();
});

it("pages the reviews with the token; the newest is a day old and one is past the 28-day line", async () => {
  const one = await fetchReviewPage(access, LOC, null);
  expect(one.nextPageToken).toBe("page-2");
  const two = await fetchReviewPage(access, LOC, one.nextPageToken);
  expect(two.nextPageToken).toBeNull();
  const ages = [...one.reviews, ...two.reviews].map((r) => (Date.now() - r.updateTime.getTime()) / 86_400_000);
  expect(Math.round(ages[0])).toBe(1);
  expect(ages.some((a) => a > 28)).toBe(true);
});

it("gives every asked day but each 7th, and a reply is an upsert answered with its text", async () => {
  const days = await fetchDailyMetrics(access, LOC, "2026-12-01", "2026-12-14");
  expect(days.length).toBe(12);
  const res = await fetch(`${base}/v4/${LOC}/reviews/r-one/reply`, { method: "PUT", headers: { authorization: "Bearer t" }, body: JSON.stringify({ comment: "Thanks" }) });
  expect(await res.json()).toMatchObject({ comment: "Thanks", reviewReplyState: "PENDING" });
});

it("can be made to fail every call", async () => {
  await fetch(`${base}/__fail?status=429`, { method: "POST" });
  await expect(fetchReviewPage(access, LOC, null)).rejects.toMatchObject({ reason: "rate_limited" });
  await fetch(`${base}/__fail?status=none`, { method: "POST" });
  expect((await fetchReviewPage(access, LOC, null)).reviews.length).toBe(3);
});
