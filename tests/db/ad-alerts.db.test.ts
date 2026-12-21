import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { DataSource } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { ensureSystemRoles } from "@/server/auth/permissions";
import { ADS_ALERTS_JOB, enqueueAdAlerts, listAlerts, runAdAlerts } from "@/server/ads/alerts";
import { addDays } from "@/server/data/sources";

/**
 * The ads.alerts job against Postgres: one alert per episode (reruns, consecutive days, a gap), OVER_PACE once a month
 * when two accounts race, brand-scoped keys and reads, and listAlerts' two windows.
 */
let ws: string;
let owner: string;
const S = "2026-11-25";
const A = "aa-a";
const B = "aa-b";

async function adSource(brandId: string, externalId: string, syncedThrough = S, kind: "META_ADS" | "GOOGLE_ADS" = "META_ADS") {
  return prisma.dataSource.create({
    data: {
      workspaceId: ws, brandId, kind, externalId, label: externalId, syncedThrough: new Date(syncedThrough),
      settings: { currency: "EUR", reportsIn: "Europe/Paris", backfill: { start: "2026-06-01", end: "2026-11-20", days: 7 } },
    },
  });
}
/** One campaign's spend per day for an account of a brand. */
async function spend(brandId: string, accountId: string, byDay: Record<string, number>, platform: "META" | "GOOGLE" = "META") {
  await prisma.adDay.createMany({
    data: Object.entries(byDay).map(([day, amount]) => ({
      workspaceId: ws, brandId, platform, accountId, campaignId: "c1", campaignName: "Campaign", day: new Date(day),
      currency: "EUR", spend: String(amount), impressions: 100, clicks: 5, purchases: 0, purchaseValue: "0",
    })),
  });
}
const flat = (from: string, to: string, amount: number) => {
  const out: Record<string, number> = {};
  for (let d = from; d <= to; d = addDays(d, 1)) out[d] = amount;
  return out;
};
const run = (s: DataSource, day = S, brandId = s.brandId) => runAdAlerts({ workspaceId: ws, brandId, dataSourceId: s.id, day });
const alerts = (brandId = A) => prisma.adAlert.findMany({ where: { brandId }, orderBy: [{ kind: "asc" }, { firstDay: "asc" }] });
const ymd = (d: Date) => d.toISOString().slice(0, 10);

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-ad-alerts" } })).id;
  for (const id of [A, B]) await prisma.brand.create({ data: { id, workspaceId: ws, slug: id, displayName: id } });
  await ensureSystemRoles(ws);
  owner = (await prisma.user.create({ data: { email: "owner@ad-alerts.test" } })).id;
  const role = await prisma.role.findFirstOrThrow({ where: { workspaceId: ws, slug: "owner" } });
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: owner, roleId: role.id } });
});
beforeEach(async () => {
  vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
  await prisma.notification.deleteMany({});
  await prisma.adAlert.deleteMany({});
  await prisma.adDay.deleteMany({});
  await prisma.adBudget.deleteMany({});
  await prisma.dataSource.deleteMany({});
  await prisma.job.deleteMany({});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("enqueueAdAlerts", () => {
  it("queues once per source and day, and only when the run reached its own window's end", async () => {
    const s = await adSource(A, "act_1");
    const outcome = { count: 1, complete: true, window: { from: "2026-11-19", to: S } };
    await enqueueAdAlerts(s, outcome, S); // the daily run
    await enqueueAdAlerts(s, outcome, S); // Sync now the same day
    await enqueueAdAlerts(s, outcome, "2026-11-24"); // syncedThrough held short of the window
    await enqueueAdAlerts(s, { count: 1, complete: true }, S); // no window: a backfill
    const jobs = await prisma.job.findMany({ where: { type: ADS_ALERTS_JOB } });
    expect(jobs.map((j) => [j.idempotencyKey, j.payload, j.maxAttempts])).toEqual([
      [`ads-alerts:${s.id}:${S}`, { workspaceId: ws, brandId: A, dataSourceId: s.id, day: S }, 3],
    ]);
  });
});

describe("runAdAlerts", () => {
  it("the same day twice → one alert", async () => {
    const s = await adSource(A, "act_1");
    await spend(A, "act_1", { ...flat("2026-11-18", "2026-11-24", 40), [S]: 60 });
    await run(s);
    await run(s);
    const rows = await alerts();
    expect(rows.map((a) => [a.kind, a.subjectKey, a.dedupeKey, ymd(a.firstDay), ymd(a.lastDay)])).toEqual([
      ["SPEND_UP", `SPEND_UP:${A}:act_1`, `SPEND_UP:${A}:act_1:${S}`, S, S],
    ]);
    expect(rows[0].values).toMatchObject({ now: "60.00", baseline: "40.00" });
  });

  it("D then D+1 → one alert whose lastDay and figures move", async () => {
    const s = await adSource(A, "act_1", "2026-11-26");
    await spend(A, "act_1", { ...flat("2026-11-18", "2026-11-24", 40), [S]: 60, "2026-11-26": 100 });
    await run(s, S);
    await run(s, "2026-11-26");
    const rows = await alerts();
    expect(rows.map((a) => [a.kind, ymd(a.firstDay), ymd(a.lastDay)])).toEqual([["SPEND_UP", S, "2026-11-26"]]);
    // The episode's update sends no second notice.
    expect((await prisma.notification.findMany()).map((n) => [n.kind, n.userId, n.adAlertId, n.taskId])).toEqual([["AD_ALERT", owner, rows[0].id, null]]);
    expect(rows[0].values).toMatchObject({ day: "2026-11-26", now: "100.00" });
    // A rerun of the earlier day keeps the later day and its figures.
    await run(s, S);
    const again = await alerts();
    expect([ymd(again[0].lastDay), (again[0].values as { day: string }).day]).toEqual(["2026-11-26", "2026-11-26"]);
  });

  it("a gap of a day → a new alert", async () => {
    const s = await adSource(A, "act_1", "2026-11-27");
    await spend(A, "act_1", { ...flat("2026-11-18", "2026-11-24", 40), [S]: 60, "2026-11-26": 40, "2026-11-27": 200 });
    await run(s, S);
    await run(s, "2026-11-27");
    expect((await alerts()).map((a) => [a.kind, ymd(a.firstDay), ymd(a.lastDay)])).toEqual([
      ["SPEND_UP", S, S],
      ["SPEND_UP", "2026-11-27", "2026-11-27"],
    ]);
  });

  it("a late run of an earlier day → its own alert, not folded into a later episode", async () => {
    const s = await adSource(A, "act_1", "2026-11-27");
    await spend(A, "act_1", { ...flat("2026-11-17", "2026-11-23", 40), "2026-11-24": 70, [S]: 40, "2026-11-26": 40, "2026-11-27": 200 });
    await run(s, "2026-11-27");
    await run(s, "2026-11-24");
    expect((await alerts()).map((a) => [a.kind, ymd(a.firstDay), ymd(a.lastDay)])).toEqual([
      ["SPEND_UP", "2026-11-24", "2026-11-24"],
      ["SPEND_UP", "2026-11-27", "2026-11-27"],
    ]);
  });

  it("a month's last day, evaluated on the 1st of the next → no OVER_PACE (it would be closed already)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T06:00:00Z"));
    const s = await adSource(A, "act_1", "2026-11-30");
    await spend(A, "act_1", flat("2026-11-01", "2026-11-30", 30));
    await prisma.adBudget.create({ data: { workspaceId: ws, brandId: A, platform: "META", month: new Date("2026-11-01"), amount: "600", currency: "EUR", updatedByUserId: "u1" } });
    await run(s, "2026-11-30");
    expect((await alerts()).filter((a) => a.kind === "OVER_PACE")).toEqual([]);
  });

  it("two accounts' jobs at once → one OVER_PACE for the month", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T06:00:00Z"));
    const one = await adSource(A, "act_1");
    const two = await adSource(A, "act_2");
    await spend(A, "act_1", flat("2026-11-01", S, 30));
    await spend(A, "act_2", flat("2026-11-01", S, 30));
    await prisma.adBudget.create({ data: { workspaceId: ws, brandId: A, platform: "META", month: new Date("2026-11-01"), amount: "600", currency: "EUR", updatedByUserId: "u1" } });
    await Promise.all([run(one), run(two)]);
    await run(one); // the next run of the same month moves it on
    const pace = (await alerts()).filter((a) => a.kind === "OVER_PACE");
    expect(pace.map((a) => [a.subjectKey, a.dedupeKey, ymd(a.firstDay), a.accountId, a.currency])).toEqual([
      [`OVER_PACE:${A}:2026-11`, `OVER_PACE:${A}:2026-11`, S, null, "EUR"],
    ]);
    expect(await prisma.notification.count({ where: { adAlertId: pace[0].id } })).toBe(1);
  });

  it("two brands sharing one ad account each get their own SPEND_UP", async () => {
    const a = await adSource(A, "act_1");
    const b = await adSource(B, "act_1");
    for (const brand of [A, B]) await spend(brand, "act_1", { ...flat("2026-11-18", "2026-11-24", 40), [S]: 60 });
    await run(a);
    await run(b);
    expect((await alerts(A)).map((x) => x.subjectKey)).toEqual([`SPEND_UP:${A}:act_1`]);
    expect((await alerts(B)).map((x) => x.subjectKey)).toEqual([`SPEND_UP:${B}:act_1`]);
  });

  it("a payload naming another brand's source does nothing; another brand's rows are never read", async () => {
    const a = await adSource(A, "act_1");
    await adSource(B, "act_1");
    await spend(A, "act_1", flat("2026-11-18", S, 40)); // flat: nothing to raise
    await spend(B, "act_1", { ...flat("2026-11-18", "2026-11-24", 40), [S]: 900 });
    await run(a, S, B);
    expect(await prisma.adAlert.count()).toBe(0);
    await run(a);
    expect(await prisma.adAlert.count()).toBe(0);
  });

  it("a day past the source's syncedThrough, or a switched-off source, does nothing", async () => {
    const s = await adSource(A, "act_1", "2026-11-24");
    await spend(A, "act_1", { ...flat("2026-11-18", "2026-11-24", 40), [S]: 60 });
    await run(s);
    await prisma.dataSource.update({ where: { id: s.id }, data: { syncedThrough: new Date(S), status: "OFF" } });
    await run(s);
    expect(await prisma.adAlert.count()).toBe(0);
  });
});

describe("runAdAlerts: NO_PURCHASES on Meta by AdCampaign.objective", () => {
  it("OUTCOME_SALES and legacy CONVERSIONS raise; OUTCOME_TRAFFIC and OUTCOME_AWARENESS don't; a new objective name still raises; an archived one doesn't, nor one that was never in the list", async () => {
    const s = await adSource(A, "act_1");
    // Meta: S − 3 = 11-22; no purchases 11-20..11-22 after one on 11-10.
    const objectives: Record<string, string> = { sales: "OUTCOME_SALES", legacy: "CONVERSIONS", traffic: "OUTCOME_TRAFFIC", awareness: "OUTCOME_AWARENESS", newname: "OUTCOME_FUTURE", archived: "OUTCOME_SALES" };
    await prisma.adDay.createMany({
      data: [...Object.keys(objectives), "unread"].flatMap((campaignId) => [["2026-11-10", 1], ["2026-11-20", 0], ["2026-11-21", 0], ["2026-11-22", 0]].map(([day, purchases]) => ({
        workspaceId: ws, brandId: A, platform: "META" as const, accountId: "act_1", campaignId, campaignName: campaignId, day: new Date(day),
        currency: "EUR", spend: "30", impressions: 100, clicks: 5, purchases: String(purchases), purchaseValue: String(Number(purchases) * 50),
      }))),
    });
    await prisma.adCampaign.createMany({
      data: Object.entries(objectives).map(([campaignId, objective]) => ({
        workspaceId: ws, brandId: A, platform: "META" as const, accountId: "act_1", campaignId, name: campaignId, status: campaignId === "archived" ? "REMOVED" as const : "ACTIVE" as const, platformStatus: "ACTIVE", objective, readAt: new Date(),
      })),
    });
    await run(s);
    await prisma.adCampaign.deleteMany({});
    const raised = (await alerts()).filter((a) => a.kind === "NO_PURCHASES").map((a) => a.campaignId).sort();
    expect(raised).toEqual(["legacy", "newname", "sales"]);
  });

  it("a campaign without a row still raises while the account's campaigns weren't read lately", async () => {
    const s = await adSource(A, "act_1");
    await prisma.adDay.createMany({
      data: ([["2026-11-10", 1], ["2026-11-20", 0], ["2026-11-21", 0], ["2026-11-22", 0]] as const).map(([day, purchases]) => ({
        workspaceId: ws, brandId: A, platform: "META" as const, accountId: "act_1", campaignId: "unread", campaignName: "unread", day: new Date(day),
        currency: "EUR", spend: "30", impressions: 100, clicks: 5, purchases: String(purchases), purchaseValue: String(purchases * 50),
      })),
    });
    await prisma.adCampaign.create({
      data: { workspaceId: ws, brandId: A, platform: "META", accountId: "act_1", campaignId: "old", name: "old", status: "ACTIVE", platformStatus: "ACTIVE", readAt: new Date(Date.now() - 4 * 86_400_000) },
    });
    await run(s);
    await prisma.adCampaign.deleteMany({});
    expect((await alerts()).filter((a) => a.kind === "NO_PURCHASES").map((a) => a.campaignId)).toEqual(["unread"]);
  });
});

describe("runAdAlerts on Google Ads", () => {
  const G = "1234567890";
  const budget = (platform: "META" | "GOOGLE") =>
    prisma.adBudget.create({ data: { workspaceId: ws, brandId: A, platform, month: new Date("2026-11-01"), amount: "600", currency: "EUR", updatedByUserId: "u1" } });

  it("SPEND_UP, ROAS_DOWN (7 days back) and NO_PURCHASES on Google rows, stored as GOOGLE; Meta's rows are never read", async () => {
    const s = await adSource(A, G, S, "GOOGLE_ADS");
    // Purchases: a steady week, then 11-18 (S − 7) with a ROAS drop; c2 spends without purchases 11-16..18 after buying before.
    const rows: { day: string; campaignId: string; spend: number; purchases: number; value: number }[] = [];
    for (let d = "2026-11-11"; d <= S; d = addDays(d, 1)) rows.push({ day: d, campaignId: "c1", spend: d === S ? 300 : 100, purchases: 4, value: d === "2026-11-18" ? 0 : 400 });
    rows.find((r) => r.day === "2026-11-18")!.purchases = 6;
    rows.find((r) => r.day === "2026-11-18")!.value = 150;
    for (const [day, purchases] of [["2026-11-10", 1], ["2026-11-16", 0], ["2026-11-17", 0], ["2026-11-18", 0]] as const) rows.push({ day, campaignId: "c2", spend: 30, purchases, value: purchases * 50 });
    await prisma.adDay.createMany({
      data: rows.map((r) => ({
        workspaceId: ws, brandId: A, platform: "GOOGLE" as const, accountId: G, campaignId: r.campaignId, campaignName: `Google ${r.campaignId}`, day: new Date(r.day),
        currency: "EUR", spend: String(r.spend), impressions: 100, clicks: 5, purchases: String(r.purchases), purchaseValue: String(r.value),
      })),
    });
    await spend(A, "act_1", { ...flat("2026-11-18", "2026-11-24", 40), [S]: 900 }); // Meta: would raise SPEND_UP if read
    // c2 was read by the campaign read under a newer name: the alert takes it.
    await prisma.adCampaign.create({
      data: { workspaceId: ws, brandId: A, platform: "GOOGLE", accountId: G, campaignId: "c2", name: "Read c2", status: "ACTIVE", platformStatus: "ENABLED", readAt: new Date() },
    });
    await run(s);
    await prisma.adCampaign.deleteMany({});
    const found = await alerts();
    expect(found.find((a) => a.kind === "NO_PURCHASES")?.campaignName).toBe("Read c2");
    expect(found.map((a) => [a.kind, a.platform, a.accountId, ymd(a.firstDay)])).toEqual([
      ["SPEND_UP", "GOOGLE", G, S],
      ["ROAS_DOWN", "GOOGLE", G, "2026-11-18"],
      ["NO_PURCHASES", "GOOGLE", G, "2026-11-18"],
    ]);
    const { alerts: listed } = await listAlerts({ workspaceId: ws, brandId: A }, { recentFrom: "2026-11-25" }, 10);
    expect(listed.map((a) => [a.kind, a.platform])).toEqual([["SPEND_UP", "GOOGLE"], ["ROAS_DOWN", "GOOGLE"], ["NO_PURCHASES", "GOOGLE"]]);
    expect(listed[0].text).toMatch(/^Google Ads spend up 188% on 123-456-7890: 300\.00 EUR on 2026-11-25 vs 104\.29 a day/);
  });

  it("NO_PURCHASES by AdCampaign.objective: Shopping, PMax and Search raise, Display doesn't, unknown and unread ones still raise", async () => {
    const s = await adSource(A, G, S, "GOOGLE_ADS");
    const objectives: Record<string, string | null> = { shop: "SHOPPING", pmax: "PERFORMANCE_MAX", search: "SEARCH", display: "DISPLAY", unspecified: "UNSPECIFIED", none: null };
    const ids = [...Object.keys(objectives), "unread"];
    await prisma.adDay.createMany({
      data: ids.flatMap((campaignId) => [["2026-11-10", 1], ["2026-11-16", 0], ["2026-11-17", 0], ["2026-11-18", 0]].map(([day, purchases]) => ({
        workspaceId: ws, brandId: A, platform: "GOOGLE" as const, accountId: G, campaignId, campaignName: campaignId, day: new Date(day),
        currency: "EUR", spend: "30", impressions: 100, clicks: 5, purchases: String(purchases), purchaseValue: String(Number(purchases) * 50),
      }))),
    });
    await prisma.adCampaign.createMany({
      data: Object.entries(objectives).map(([campaignId, objective]) => ({
        workspaceId: ws, brandId: A, platform: "GOOGLE" as const, accountId: G, campaignId, name: campaignId, status: "ACTIVE" as const, platformStatus: "ENABLED", objective, readAt: new Date(),
      })),
    });
    // Another brand's DISPLAY row for the same account and campaign id doesn't silence brand A's campaign.
    await prisma.adCampaign.create({
      data: { workspaceId: ws, brandId: B, platform: "GOOGLE", accountId: G, campaignId: "unread", name: "x", status: "ACTIVE", platformStatus: "ENABLED", objective: "DISPLAY", readAt: new Date() },
    });
    await run(s);
    await prisma.adCampaign.deleteMany({});
    const raised = (await alerts()).filter((a) => a.kind === "NO_PURCHASES").map((a) => a.campaignId).sort();
    expect(raised).toEqual(["none", "pmax", "search", "shop", "unread", "unspecified"]);
  });

  it("switched off: a Google job queued before the switch raises nothing", async () => {
    const s = await adSource(A, G, S, "GOOGLE_ADS");
    await spend(A, G, { ...flat("2026-11-18", "2026-11-24", 40), [S]: 900 }, "GOOGLE");
    vi.stubEnv("GOOGLE_ADS_ENABLED", "");
    await run(s);
    expect(await alerts()).toEqual([]);
  });

  it("Meta and Google over pace in one month → two alerts and two notices; a rerun → none; each job paces its own platform only", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T06:00:00Z"));
    const meta = await adSource(A, "act_1");
    const google = await adSource(A, G, S, "GOOGLE_ADS");
    await spend(A, "act_1", flat("2026-11-01", S, 30));
    await spend(A, G, flat("2026-11-01", S, 30), "GOOGLE");
    await budget("META");
    await budget("GOOGLE");
    // Pacing reads spend with one groupBy per platform paced: each job reads its own platform's only.
    const spendReads = vi.spyOn(prisma.adDay, "groupBy");
    const platformsRead = () => spendReads.mock.calls.map((c) => (c[0].where?.platform as { in: string[] }).in);
    await run(meta);
    expect(platformsRead()).toEqual([["META"]]);
    spendReads.mockClear();
    await run(google);
    expect(platformsRead()).toEqual([["GOOGLE"]]);
    spendReads.mockRestore();
    await run(meta);
    await run(google);
    const pace = (await alerts()).filter((a) => a.kind === "OVER_PACE");
    expect(pace.map((a) => [a.platform, a.subjectKey])).toEqual([
      ["META", `OVER_PACE:${A}:2026-11`],
      ["GOOGLE", `OVER_PACE:${A}:GOOGLE:2026-11`],
    ]);
    expect(await prisma.notification.count({ where: { adAlertId: { in: pace.map((a) => a.id) } } })).toBe(2);
  });
});

describe("listAlerts", () => {
  const alert = (brandId: string, kind: "SPEND_UP" | "NO_PURCHASES", key: string, lastDay: string, createdAt: string) =>
    prisma.adAlert.create({
      data: {
        workspaceId: ws, brandId, kind, accountId: "act_1", campaignName: kind === "NO_PURCHASES" ? "Spring" : null, currency: "EUR",
        firstDay: new Date(lastDay), lastDay: new Date(lastDay), values: { day: lastDay, spend: "30.00", now: "60.00", baseline: "40.00", ratio: "1.50" },
        subjectKey: key, dedupeKey: `${key}:${lastDay}`, createdAt: new Date(createdAt),
      },
    });

  it("by when they were raised, and by when they were last seen (conversion kinds 3 days earlier); never another brand's", async () => {
    await alert(A, "SPEND_UP", "s1", "2026-11-20", "2026-11-21T06:00:00Z");
    await alert(A, "NO_PURCHASES", "n1", "2026-11-16", "2026-11-20T06:00:00Z");
    await alert(A, "NO_PURCHASES", "n2", "2026-11-14", "2026-11-18T06:00:00Z");
    await alert(A, "SPEND_UP", "s2", "2026-11-10", "2026-11-11T06:00:00Z");
    await alert(B, "SPEND_UP", "b1", "2026-11-20", "2026-11-21T06:00:00Z");
    const scope = { workspaceId: ws, brandId: A };

    const week = await listAlerts(scope, { createdFrom: new Date("2026-11-16T08:00:00Z"), createdBefore: new Date("2026-11-21T06:00:00Z") }, 10);
    expect(week.alerts.map((a) => a.lastDay)).toEqual(["2026-11-16", "2026-11-14"]);

    const recent = await listAlerts(scope, { recentFrom: "2026-11-19" }, 10);
    expect(recent.alerts.map((a) => [a.kind, a.lastDay])).toEqual([["SPEND_UP", "2026-11-20"], ["NO_PURCHASES", "2026-11-16"]]);
    expect(recent.alerts[1].text).toContain('Campaign "Spring"');

    const capped = await listAlerts(scope, { recentFrom: "2026-11-01" }, 2);
    expect([capped.alerts.length, capped.more]).toEqual([2, 2]);
  });

  it("recentFrom: Google's conversion kinds counted from 7 days before, Meta's from 3", async () => {
    await prisma.adAlert.create({
      data: {
        workspaceId: ws, brandId: A, kind: "NO_PURCHASES", platform: "GOOGLE", accountId: "1234567890", campaignName: "Search", currency: "EUR",
        firstDay: new Date("2026-11-13"), lastDay: new Date("2026-11-13"), values: { day: "2026-11-13", spend: "30.00" }, subjectKey: "g1", dedupeKey: "g1:2026-11-13",
      },
    });
    await alert(A, "NO_PURCHASES", "m1", "2026-11-13", "2026-11-20T06:00:00Z");
    const recent = await listAlerts({ workspaceId: ws, brandId: A }, { recentFrom: "2026-11-19" }, 10);
    expect(recent.alerts.map((a) => [a.platform, a.lastDay])).toEqual([["GOOGLE", "2026-11-13"]]);
    vi.stubEnv("GOOGLE_ADS_ENABLED", ""); // switched off: Google's alerts hide with its rows
    expect((await listAlerts({ workspaceId: ws, brandId: A }, { recentFrom: "2026-11-01" }, 10)).alerts.map((a) => a.platform)).toEqual(["META"]);
  });

  it("the chat's window: 7 days back, conversion kinds counted from 3 days before; open by kind", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const ago = (n: number) => addDays(today, -n);
    await alert(A, "SPEND_UP", "s-old", ago(8), new Date().toISOString());
    await alert(A, "SPEND_UP", "s-new", ago(1), new Date().toISOString());
    await alert(A, "NO_PURCHASES", "n-4", ago(4), new Date().toISOString());
    await alert(A, "NO_PURCHASES", "n-9", ago(9), new Date().toISOString());
    await alert(A, "NO_PURCHASES", "n-11", ago(11), new Date().toISOString());
    await alert(B, "SPEND_UP", "b-new", ago(1), new Date().toISOString());
    const { alerts: seen } = await listAlerts({ workspaceId: ws, brandId: A }, { recentFrom: ago(7) }, 10);
    expect(seen.map((a) => [a.kind, a.lastDay, a.open])).toEqual([
      ["SPEND_UP", ago(1), true],
      ["NO_PURCHASES", ago(4), true],
      ["NO_PURCHASES", ago(9), false],
    ]);
  });
});
