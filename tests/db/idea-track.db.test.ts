import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));

import type { Prisma } from "@prisma/client";
import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/track/route";
import { GET as contentGet } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/route";
import { creatorAgent } from "@/server/agents/definitions/creator";
import { limitKey, resetRateLimit } from "@/server/auth/rate-limit";
import { prisma } from "@/server/db/prisma";
import { TRACK_PAGE_SIZE, type TrackPage } from "@/shared";

/** Track (GET opportunities/track) through the real brand guard. */
let ws: string;
let brand: string;
let other: string;
let many: string;
let posted: string;
const users: Record<string, string> = {};
const ids: Record<string, string> = {};
const DAY = 86_400_000;
const soon = (days: number) => new Date(Date.now() + days * DAY);

const idea = async (title: string, over: Partial<Prisma.OpportunityUncheckedCreateInput> = {}) =>
  (ids[title] = (await prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: randomUUID(), title, summary: "s", angle: "a", reason: "r", decision: "RECOMMEND", channels: ["INSTAGRAM_POST"], score: 50, ...over } })).id);
const post = async (title: string, over: Partial<Prisma.ContentItemUncheckedCreateInput> = {}) =>
  (ids[title] = (await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title, channel: "INSTAGRAM_POST", ...over } })).id);
const version = async (contentItemId: string, overall?: "PASS" | "BLOCKER", n = 1) =>
  prisma.contentVersion.create({ data: { contentItemId, version: n, body: {}, createdBy: "agent", ...(overall ? { checks: { create: { overall, results: [] } } } : {}) } });
const get = async (query = "", b = brand, as = "editor") => {
  who.userId = users[as]!;
  const res = await GET(new Request(`http://x/track${query}`), { params: Promise.resolve({ workspaceId: ws, brandId: b }) });
  return { status: res.status, body: (await res.json()) as TrackPage };
};
const titles = (p: TrackPage) => p.ideas.map((o) => o.title);

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-track" } })).id;
  const b = async (slug: string) => (await prisma.brand.create({ data: { workspaceId: ws, slug, displayName: slug } })).id;
  [brand, other, many] = [await b("b"), await b("b2"), await b("b3")];
  await prisma.brandProfile.create({ data: { workspaceId: ws, brandId: brand, timeZone: "Asia/Kolkata" } });
  for (const [k, permissions] of Object.entries({ editor: ["brand.read", "content.create", "agents.read"], reviewer: ["brand.read"], nobody: [] as string[] })) {
    const role = await prisma.role.create({ data: { workspaceId: ws, slug: k, name: k, permissions } });
    users[k] = (await prisma.user.create({ data: { email: `${k}@track.test`, name: k } })).id;
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: users[k]!, roleId: role.id } });
  }
  const account = (await prisma.integrationConnection.create({ data: { workspaceId: ws, brandId: brand, provider: "INSTAGRAM", externalAccountId: "oak", displayName: "@oak", scopes: [], credentialKeyVersion: 1, connectedByUserId: users.editor! } })).id;
  posted = (await prisma.integrationConnection.create({ data: { workspaceId: ws, brandId: brand, provider: "INSTAGRAM", externalAccountId: "elm", displayName: "@elm", scopes: [], credentialKeyVersion: 1, connectedByUserId: users.editor! } })).id;
  const wf = (await prisma.contentWorkflow.create({ data: { workspaceId: ws, brandId: brand, requestId: "held", source: "web-wizard", status: "REVIEW_IDEAS", input: {} } })).id;

  // One idea on four channels, at four steps.
  const oak = await idea("Caring for 100% oiled oak", { status: "PLANNED" });
  await post("Oak IG", { opportunityId: oak, status: "BRIEF_READY", scheduledFor: soon(3), connectionId: account });
  await version(await post("Oak Pin", { opportunityId: oak, channel: "PINTEREST_PIN", status: "AWAITING_APPROVAL", scheduledFor: soon(2) }), "PASS");
  await version(await post("Oak FB", { opportunityId: oak, channel: "FACEBOOK_POST", status: "DRAFT_REVIEW", scheduledFor: soon(1) }), "BLOCKER");
  await post("Oak Threads", { opportunityId: oak, channel: "THREADS_POST", status: "PUBLISHED", scheduledFor: soon(-4) });
  await post("Oak cancelled", { opportunityId: oak, status: "CANCELLED" });
  const old = await idea("Winter table", { status: "PLANNED" });
  await post("Table post", { opportunityId: old, status: "REJECTED", scheduledFor: soon(-9) });
  await idea("Short one", { status: "SHORTLISTED", score: 10 });
  await idea("Held one", { status: "SHORTLISTED", score: 9, workflowId: wf });
  await idea("Held past its window", { status: "SHORTLISTED", score: 8, workflowId: wf, validUntil: soon(-1) });
  await idea("New one", { score: 99 });
  await idea("Later one", { status: "SNOOZED", snoozedUntil: soon(5) });
  // Left out: closed ideas without a post, and one whose window has passed.
  await idea("Dismissed bare", { status: "DISMISSED" });
  await idea("Archived bare", { status: "ARCHIVED" });
  await idea("Expired bare", { status: "EXPIRED" });
  await idea("Window passed", { validUntil: soon(-1) });
  const gone = await idea("Dismissed with a post", { status: "DISMISSED" });
  await post("Post of a dismissed idea", { opportunityId: gone, status: "PLANNED" });
  await post("By itself", { status: "SCHEDULED", scheduledFor: soon(6) });
  await post("By itself, past", { status: "PUBLISHED", scheduledFor: soon(-30) });

  await prisma.opportunity.create({ data: { workspaceId: ws, brandId: other, dedupeKey: "t", title: "Theirs oak", summary: "s", angle: "a", reason: "r", decision: "RECOMMEND", channels: [], score: 99, items: { create: { workspaceId: ws, brandId: other, title: "Their post", channel: "X_POST" } } } });
  await prisma.contentItem.create({ data: { workspaceId: ws, brandId: other, title: "Their loose post", channel: "X_POST" } });

  await prisma.opportunity.createMany({ data: Array.from({ length: TRACK_PAGE_SIZE * 2 + 5 }, (_, i) => ({ workspaceId: ws, brandId: many, dedupeKey: `m${i}`, title: `Idea number ${i}`, summary: "s", angle: "a", reason: "r", decision: "RECOMMEND" as const, channels: [], score: 50 })) });
  const last = await prisma.opportunity.create({ data: { workspaceId: ws, brandId: many, dedupeKey: "needle", title: "Needle", summary: "s", angle: "a", reason: "r", decision: "RECOMMEND", channels: [], score: 1 } });
  ids.needle = last.id;
});
beforeEach(async () => {
  for (const u of Object.values(users)) await resetRateLimit(limitKey("ideas-read", u));
  await prisma.agentRun.deleteMany({ where: { brandId: brand } });
});

describe("GET opportunities/track", () => {
  it("shows an idea with its posts on four channels at four steps, by date, and what is next", async () => {
    const { body } = await get();
    const oak = body.ideas[0]!;
    expect(oak).toMatchObject({ title: "Caring for 100% oiled oak", status: "PLANNED", postCount: 4, steps: { brief: 1, awaiting: 1, attention: 1, published: 1 } });
    expect(oak.posts.map((p) => [p.title, p.channel, p.step])).toEqual([
      ["Oak Threads", "THREADS_POST", "published"], ["Oak FB", "FACEBOOK_POST", "attention"], ["Oak Pin", "PINTEREST_PIN", "awaiting"], ["Oak IG", "INSTAGRAM_POST", "brief"],
    ]);
    expect(oak.nextAt).toBe(oak.posts[1]!.scheduledFor);
    expect(oak.posts[3]!.account).toBe("@oak");
    expect(oak.posts[2]!.account).toBeNull();
  });

  it("orders ideas by what goes out next, then past ones, shortlisted, to decide and snoozed, and leaves closed ones out", async () => {
    const { body } = await get();
    expect(titles(body)).toEqual(["Caring for 100% oiled oak", "Winter table", "Dismissed with a post", "Short one", "Held one", "Held past its window", "New one", "Later one"]);
    expect(body.ideas.filter((o) => o.inWorkflow).map((o) => o.title)).toEqual(["Held one", "Held past its window"]);
    expect(body.total).toBe(8);
  });

  it("keeps the posts not from an idea in their own group, the coming ones first", async () => {
    const { body } = await get();
    expect(body.rest).toMatchObject({ postCount: 2, matched: 2 });
    expect(body.rest!.posts.map((p) => p.title)).toEqual(["By itself", "By itself, past"]);
    expect((await get("?rest=1")).body.rest).toMatchObject({ matched: 2, posts: [{ title: "By itself" }] });
  });

  it("never tells a reviewer an idea was dismissed: with a post it reads as planned, and no account is named", async () => {
    const dismissed = `?idea=${ids["Dismissed with a post"]}`;
    const { body } = await get("", brand, "reviewer");
    expect(titles(body)).not.toContain("Dismissed bare");
    expect(JSON.stringify(body)).not.toMatch(/DISMISSED|@oak|dismissReason|score/);
    expect((await get(dismissed, brand, "reviewer")).body).toMatchObject({ total: 1, ideas: [{ status: "PLANNED", posts: [{ title: "Post of a dismissed idea" }] }] });
    expect((await get(dismissed)).body.ideas[0]!.status).toBe("DISMISSED");
  });

  it("never shows another brand's ideas or posts, nor anything without brand.read", async () => {
    for (const q of ["", "?q=their", "?rest=500"]) expect(JSON.stringify((await get(q)).body)).not.toContain("Their");
    expect((await get("", brand, "nobody")).status).toBe(403);
  });

  it("searches the idea's name as typed, and finds an idea past the first page", async () => {
    expect(titles((await get("?q=100%25%20OILED")).body)).toEqual(["Caring for 100% oiled oak"]);
    expect((await get("?q=_")).body.total).toBe(0);
    const all = (await get("", many)).body;
    expect(all.total).toBe(TRACK_PAGE_SIZE * 2 + 6);
    expect(titles(all)).not.toContain("Needle");
    expect(titles((await get("?q=needle", many)).body)).toEqual(["Needle"]);
    expect(titles((await get(`?idea=${ids.needle}`, many)).body)).toEqual(["Needle"]);
  });

  it("pages without a gap or a repeat, and answers the last page past the end", async () => {
    const pages = await Promise.all([1, 2, 3].map(async (n) => titles((await get(`?page=${n}`, many)).body)));
    expect(pages.map((p) => p.length)).toEqual([TRACK_PAGE_SIZE, TRACK_PAGE_SIZE, 6]);
    expect(new Set(pages.flat()).size).toBe(TRACK_PAGE_SIZE * 2 + 6);
    const past = (await get("?page=99", many)).body;
    expect(past.page).toBe(3);
    expect(titles(past)).toEqual(pages[2]);
  });

  it("filters by step: only those posts, with the idea's own totals kept", async () => {
    const { body } = await get("?step=attention");
    expect(titles(body)).toEqual(["Caring for 100% oiled oak"]);
    expect(body.ideas[0]).toMatchObject({ postCount: 4, posts: [{ title: "Oak FB" }] });
    expect(body.rest).toBeNull();
    expect(titles((await get("?step=rejected")).body)).toEqual(["Winter table"]);
    expect((await get("?step=scheduled")).body).toMatchObject({ total: 0, rest: { matched: 1 } });
  });

  it("filters by days in the business's zone, both included", async () => {
    // 20:00 UTC on the 10th is 01:30 on the 11th in Kolkata.
    const id = await post("Late night", { scheduledFor: new Date("2031-03-10T20:00:00Z") });
    const found = async (q: string) => (await get(q)).body.rest?.posts.map((p) => p.title) ?? [];
    expect(await found("?from=2031-03-11&to=2031-03-11")).toEqual(["Late night"]);
    expect(await found("?from=2031-03-10&to=2031-03-10")).toEqual([]);
    expect(await found("?from=2031-03-11")).toEqual(["Late night"]);
    await prisma.contentItem.delete({ where: { id } });
  });

  it("says the Creator is writing a post only while a run has that post, to people who read the agents", async () => {
    const run = await prisma.agentRun.create({ data: { workspaceId: ws, brandId: brand, agentKey: "creator", trigger: "manual", status: "QUEUED", input: { itemId: ids["Oak IG"]! } } });
    // The posts list, which the opened post reads, says the same at every point.
    const listed = async (as: string) => {
      who.userId = users[as]!;
      const { items } = await (await contentGet(new Request("http://x/content"), { params: Promise.resolve({ workspaceId: ws, brandId: brand }) })).json();
      return (items as { id: string; writing?: boolean }[]).find((p) => p.id === ids["Oak IG"])!.writing;
    };
    const step = async (as = "editor") => {
      const now = (await get("", brand, as)).body.ideas[0]!.posts.find((p) => p.title === "Oak IG")!.step;
      expect(await listed(as)).toBe(now === "writing");
      return now;
    };
    const log = (over: object) => prisma.agentEvent.create({ data: { workspaceId: ws, brandId: brand, runId: run.id, agentKey: "creator", message: "m", ...over } });
    expect(await step()).toBe("brief");
    await prisma.agentRun.update({ where: { id: run.id },
      // Queued for 35 minutes, started now.
      data: { status: "RUNNING", createdAt: new Date(Date.now() - 35 * 60_000), startedAt: new Date() } });
    expect(await step()).toBe("writing");
    expect(await step("reviewer")).toBe("brief");
    // A run over several posts has the one its last event names.
    await prisma.agentRun.update({ where: { id: run.id }, data: { input: {} } });
    expect(await step()).toBe("brief");
    await log({ data: { writing: ids["Oak IG"]! } });
    expect(await step()).toBe("writing");
    expect((await get("?step=writing")).body.total).toBe(1);
    await log({ level: "SUCCESS", entityType: "ContentItem", entityId: ids["Oak IG"]! });
    expect(await step()).toBe("brief");
    // A run whose worker died stops counting.
    await log({ data: { writing: ids["Oak IG"]! } });
    await prisma.agentRun.update({ where: { id: run.id }, data: { startedAt: new Date(Date.now() - 31 * 60_000) } });
    expect(await step()).toBe("brief");
  });

  it("is told by the Creator itself which post it starts on", async () => {
    const id = await post("To write", { status: "BRIEF_READY", scheduledFor: soon(20), brief: { goal: "g" } });
    const log = vi.fn(async () => {});
    await creatorAgent.run({ runId: "r", brand: { workspaceId: ws, brandId: brand, displayName: "B" }, log, ai: { generateObject: async ({ mock }: { mock: unknown }) => mock } } as never, { itemId: id });
    expect(log).toHaveBeenCalledWith("INFO", expect.stringMatching(/^Writing the instagram post/), undefined, { writing: id });
    await prisma.contentItem.delete({ where: { id } });
  });

  it("says a last publish that failed or may be out, and names the account a post went out on", async () => {
    const made = async (title: string, status: "APPROVED" | "PUBLISHED" | "SCHEDULED", attempts: ("FAILED" | "PENDING_VERIFY" | "PUBLISHED" | "SCHEDULED")[]) => {
      const id = await post(title, { status, scheduledFor: soon(40), connectionId: null });
      const v = await version(id, "PASS");
      for (const [n, a] of attempts.entries())
        await prisma.publicationAttempt.create({ data: { workspaceId: ws, brandId: brand, contentItemId: id, contentVersionId: v.id, packageHash: "h", connectionId: posted, provider: "INSTAGRAM", target: {}, status: a, runAt: soon(0), createdByUserId: users.editor!, createdAt: new Date(Date.now() + n * 1000) } });
      return id;
    };
    const made4 = [await made("Failed", "APPROVED", ["FAILED"]), await made("May be out", "SCHEDULED", ["FAILED", "PENDING_VERIFY"]), await made("Sent again", "SCHEDULED", ["FAILED", "SCHEDULED"]), await made("Out", "PUBLISHED", ["PUBLISHED"])];
    const all = (await get("?rest=500")).body.rest!.posts;
    const of = (title: string) => { const p = all.find((x) => x.title === title)!; return [p.step, p.publishIssue, p.account]; };
    expect(of("Failed")).toEqual(["attention", "FAILED", null]);
    expect(of("May be out")).toEqual(["attention", "CHECK", "@elm"]);
    expect(of("Sent again")).toEqual(["scheduled", null, "@elm"]);
    expect(of("Out")).toEqual(["published", null, "@elm"]);
    await prisma.contentItem.deleteMany({ where: { id: { in: made4 } } });
  });

  it("reads the latest draft's check, not an older one", async () => {
    await version(ids["Oak FB"]!, "PASS", 2);
    expect((await get("?step=check")).body.ideas[0]!.posts.map((p) => p.title)).toEqual(["Oak FB"]);
    await prisma.contentVersion.deleteMany({ where: { contentItemId: ids["Oak FB"]!, version: 2 } });
  });

  it("refuses a filter it doesn't know", async () => {
    for (const q of ["?step=nope", "?from=10-12-2026", "?from=2026-12-10&to=2026-12-09", "?from=0001-01-01", "?to=9999-12-31", "?page=0", "?rest=501"]) expect((await get(q)).status, q).toBe(400);
  });
});
