import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => null) }));
const google = vi.hoisted(() => ({ fetchReviewPage: vi.fn(), fetchDailyMetrics: vi.fn() }));
vi.mock("@/server/data/google-business", async (orig) => ({ ...(await orig<object>()), fetchReviewPage: google.fetchReviewPage, fetchDailyMetrics: google.fetchDailyMetrics }));
// `fail.once`: the bell's recipients read throws once, inside its transaction (a DB fault quoting a value).
const fail = vi.hoisted(() => ({ once: false }));
vi.mock("@/server/notifications/ads", async (orig) => {
  const real = await orig<typeof import("@/server/notifications/ads")>();
  return { ...real, alertRecipients: async (...a: Parameters<typeof real.alertRecipients>) => {
    if (fail.once) {
      fail.once = false;
      throw Object.assign(new Error("value r leaked"), { code: "P2010" });
    }
    return real.alertRecipients(...a);
  } };
});

import type { DataSource } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { ensureSystemRoles } from "@/server/auth/permissions";
import { encryptCredentials } from "@/server/crypto/credentials";
import type { CopiedReview } from "@/server/data/google-business";
import { ensureBusinessSource } from "@/server/data/google-business-source";
import "@/server/data/google-business-sync"; // registers the GOOGLE_BUSINESS sync and its afterRun
import { runDataSync } from "@/server/data/sources";
import { countUnread, listNotifications } from "@/server/notifications/list";
import { ringLowReviews, SILENT_DAYS } from "@/server/notifications/reviews";

/**
 * The low-review bell (Business Profile plan R3): GOOGLE_BUSINESS's afterRun rings once per review that arrives at, or
 * changes to, 1–2 stars, for the workspace's owners only (brand.read + inbox.read + workspace.manage), with Google's id
 * and stars only.
 */
const B = "rb-a";
const LOC = "accounts/1/locations/2";
const DAY = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms);
let ws: string;
const users: Record<"owner" | "admin" | "manager" | "viewer" | "custom" | "noInbox", string> = { owner: "", admin: "", manager: "", viewer: "", custom: "", noInbox: "" };

const review = (id: string, rating: number | null, updated: Date, created = updated): CopiedReview => ({
  reviewId: id, rating, createTime: created, updateTime: updated, replied: false, replyUpdateTime: null, replyState: null,
});
const page = (reviews: CopiedReview[]) => ({ reviews, nextPageToken: null, skipped: 0 });
const source = () => prisma.dataSource.findFirstOrThrow({ where: { brandId: B, kind: "GOOGLE_BUSINESS", status: { not: "OFF" } } });
const run = async () => {
  const s = await source();
  await runDataSync({ dataSourceId: s.id, workspaceId: ws, brandId: B, kind: "GOOGLE_BUSINESS", mode: "daily" }, { jobId: `j-${Math.random()}`, leasedBy: null });
};
const notices = () => prisma.notification.findMany({ where: { kind: "REVIEW_ALERT" }, orderBy: [{ userId: "asc" }, { createdAt: "asc" }] });
const forOwner = async () => (await notices()).filter((n) => n.userId === users.owner);
/** A source whose copy was first whole `syncedAgo` ms ago, with these rows already copied. */
async function synced(syncedAgo: number, rows: { id: string; rating: number | null; updated: Date; created?: Date; alertedAt?: Date | null }[]) {
  const s = await source();
  await prisma.dataSource.update({ where: { id: s.id }, data: { settings: { copySyncedAt: ago(syncedAgo).toISOString() } } });
  for (const r of rows) {
    await prisma.googleReview.create({ data: { workspaceId: ws, brandId: B, locationId: LOC, reviewId: r.id, rating: r.rating, createTime: r.created ?? r.updated, updateTime: r.updated, alertedAt: r.alertedAt ?? null } });
  }
  return source();
}

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-review-bell" } })).id;
  await ensureSystemRoles(ws);
  await prisma.brand.create({ data: { id: B, workspaceId: ws, slug: B, displayName: "A" } });
  const role = (slug: string) => prisma.role.findFirstOrThrow({ where: { workspaceId: ws, slug } }).then((r) => r.id);
  const custom = await prisma.role.create({ data: { workspaceId: ws, slug: "reviews-owner", name: "Reviews owner", permissions: ["brand.read", "inbox.read", "workspace.manage"] } });
  const noInbox = await prisma.role.create({ data: { workspaceId: ws, slug: "no-inbox", name: "No inbox", permissions: ["brand.read", "workspace.manage"] } });
  const member = async (key: keyof typeof users, roleId: string, project?: string) => {
    users[key] = (await prisma.user.create({ data: { email: `${key}@review-bell.test`, name: key } })).id;
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: users[key], roleId } });
    if (project) await prisma.brandMember.create({ data: { workspaceId: ws, brandId: B, userId: users[key], roleId: await role(project) } });
  };
  await member("owner", await role("owner"));
  await member("admin", await role("admin"));
  await member("manager", await role("member"), "manager");
  await member("viewer", await role("member"), "viewer");
  await member("custom", custom.id);
  await member("noInbox", noInbox.id);
});
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv("GOOGLE_BUSINESS_SYNC_ENABLED", "true");
  await prisma.googleReview.deleteMany({});
  await prisma.notification.deleteMany({});
  await prisma.job.deleteMany({});
  await prisma.dataSource.deleteMany({});
  await prisma.integrationConnection.deleteMany({});
  await prisma.brand.update({ where: { id: B }, data: { status: "ACTIVE" } });
  await prisma.integrationConnection.create({
    data: { workspaceId: ws, brandId: B, provider: "GOOGLE_BUSINESS", externalAccountId: LOC, displayName: "Shop", scopes: [],
      encryptedCredentials: encryptCredentials({ accessToken: "ya29.test", refreshToken: "rt" }), credentialKeyVersion: 1, connectedByUserId: users.owner, tokenExpiresAt: new Date(Date.now() + 365 * DAY) },
  });
  await ensureBusinessSource({ workspaceId: ws, brandId: B });
  google.fetchDailyMetrics.mockResolvedValue([]);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.unstubAllEnvs());

describe("who gets it", () => {
  it("the Owner and a custom role with workspace.manage + inbox.read; not Admin, Manager, Viewer or workspace.manage without inbox.read", async () => {
    const s = await synced(DAY, [{ id: "r1", rating: 1, updated: ago(1000) }]);
    expect(await ringLowReviews(s, new Date((s.settings as { copySyncedAt: string }).copySyncedAt))).toBe(1);
    expect((await notices()).map((n) => n.userId).sort()).toEqual([users.owner, users.custom].sort());
  });

  it("the bell shows it to them, with its link; not to someone who lost a key", async () => {
    const t = ago(1000);
    await synced(DAY, [{ id: "AbC/1", rating: 2, updated: t }]);
    google.fetchReviewPage.mockResolvedValue(page([review("AbC/1", 2, t)]));
    await run();
    const mine = (await listNotifications(users.owner, ws)).notifications.filter((n) => n.kind === "REVIEW_ALERT");
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ category: "action", action: { label: "Open review", href: "/reviews?review=AbC%2F1" }, review: { reviewId: "AbC/1", rating: 2, changed: false } });
    expect(await countUnread(users.owner, ws)).toBe(1);
    // Someone given a notice, then not an owner any more (a role change), no longer sees it.
    await prisma.notification.create({ data: { kind: "REVIEW_ALERT", workspaceId: ws, brandId: B, userId: users.admin, data: { reviewId: "x", rating: 1, changed: false }, dedupeKey: "manual-admin" } });
    expect((await listNotifications(users.admin, ws)).notifications.some((n) => n.kind === "REVIEW_ALERT")).toBe(false);
    expect(await countUnread(users.admin, ws)).toBe(0);
  });

  it("an archived brand: no notice, the row still marked; and the bell hides an older notice there", async () => {
    const s = await synced(DAY, [{ id: "r1", rating: 1, updated: ago(1000) }]);
    await prisma.notification.create({ data: { kind: "REVIEW_ALERT", workspaceId: ws, brandId: B, userId: users.owner, data: { reviewId: "old", rating: 1, changed: false }, dedupeKey: "manual-owner" } });
    await prisma.brand.update({ where: { id: B }, data: { status: "ARCHIVED" } });
    expect(await ringLowReviews(s, ago(DAY))).toBe(1);
    expect(await prisma.notification.count({ where: { kind: "REVIEW_ALERT", dedupeKey: { not: "manual-owner" } } })).toBe(0);
    expect((await prisma.googleReview.findFirstOrThrow()).alertedAt).not.toBeNull();
    expect((await listNotifications(users.owner, ws)).notifications.some((n) => n.kind === "REVIEW_ALERT")).toBe(false);
  });
});

describe("what rings", () => {
  it("a new 2-star rings 'new'; 3 stars and no stars don't; data holds only the review id, the stars and changed", async () => {
    await synced(DAY, []);
    google.fetchReviewPage.mockResolvedValue(page([review("two", 2, ago(1000)), review("three", 3, ago(1000)), review("none", null, ago(1000))]));
    await run();
    const [n] = await forOwner();
    expect((await forOwner()).length).toBe(1);
    expect(n.data).toEqual({ reviewId: "two", rating: 2, changed: false });
    expect([n.brandId, n.taskId, n.actorId]).toEqual([B, null, null]);
  });

  it("4 → 1 rings once, as changed (a bell run while it was 4 stars leaves it unmarked)", async () => {
    await synced(DAY, [{ id: "r", rating: 4, updated: ago(2 * DAY), created: ago(2 * DAY) }]);
    google.fetchReviewPage.mockResolvedValue(page([review("r", 4, ago(2 * DAY))]));
    await run();
    expect((await prisma.googleReview.findFirstOrThrow()).alertedAt).toBeNull();
    google.fetchReviewPage.mockResolvedValue(page([review("r", 1, ago(1000), ago(2 * DAY))]));
    await run();
    await run();
    const mine = await forOwner();
    expect(mine.map((n) => n.data)).toEqual([{ reviewId: "r", rating: 1, changed: true }]);
  });

  it("1 → 5 → 1 rings once while its row lives", async () => {
    await synced(DAY, []);
    const created = ago(3000);
    google.fetchReviewPage.mockResolvedValueOnce(page([review("r", 1, created)]));
    await run();
    google.fetchReviewPage.mockResolvedValueOnce(page([review("r", 5, ago(2000), created)]));
    await run();
    google.fetchReviewPage.mockResolvedValueOnce(page([review("r", 1, ago(1000), created)]));
    await run();
    expect((await forOwner()).length).toBe(1);
  });

  it("two runs (or two workers) give one notice per person", async () => {
    const s = await synced(DAY, [{ id: "r", rating: 1, updated: ago(1000) }]);
    const [a, b] = await Promise.all([ringLowReviews(s, ago(DAY)), ringLowReviews(s, ago(DAY))]);
    expect(a + b).toBe(1);
    await ringLowReviews(s, ago(DAY));
    expect((await notices()).length).toBe(2);
  });
});

describe("what stays silent", () => {
  it("the first walk seeds its low reviews (also one changed during the run): its own afterRun rings nothing", async () => {
    google.fetchReviewPage.mockResolvedValue(page([review("low", 1, ago(DAY)), review("during", 2, new Date(Date.now() + 5000)), review("high", 5, ago(DAY))]));
    await run();
    expect((await source()).settings).toMatchObject({ copySyncedAt: expect.any(String) });
    expect(await notices()).toEqual([]);
    const rows = await prisma.googleReview.findMany({ orderBy: { reviewId: "asc" } });
    expect(rows.map((r) => [r.reviewId, r.alertedAt !== null])).toEqual([["during", true], ["high", false], ["low", true]]);
  });

  it("the first walk's own afterRun reads the run's new copySyncedAt: a low row older than it is marked, not rung", async () => {
    // A low row left unmarked (as if written by an older build) before the first walk: the walk's seed and the
    // bell's silent step both keep it quiet; the bell only knows copySyncedAt from the outcome here.
    await prisma.googleReview.create({ data: { workspaceId: ws, brandId: B, locationId: LOC, reviewId: "old", rating: 1, createTime: ago(DAY), updateTime: ago(DAY) } });
    google.fetchReviewPage.mockResolvedValue(page([review("old", 1, ago(DAY))]));
    await run();
    expect(await notices()).toEqual([]);
    expect((await prisma.googleReview.findFirstOrThrow()).alertedAt).not.toBeNull();
  });

  it("a seeded 1-star with a reply later doesn't ring", async () => {
    await synced(DAY, [{ id: "r", rating: 1, updated: ago(2 * DAY), alertedAt: ago(DAY) }]);
    google.fetchReviewPage.mockResolvedValue(page([{ ...review("r", 1, ago(1000), ago(2 * DAY)), replied: true, replyUpdateTime: ago(1000), replyState: "APPROVED" }]));
    await run();
    expect(await notices()).toEqual([]);
  });

  it(`an unmarked low row over ${SILENT_DAYS} days old is marked silently and doesn't ring after a reply`, async () => {
    const s = await synced(20 * DAY, [{ id: "r", rating: 1, updated: ago(15 * DAY) }]);
    expect(await ringLowReviews(s, ago(20 * DAY))).toBe(0);
    expect((await prisma.googleReview.findFirstOrThrow()).alertedAt).not.toBeNull();
    google.fetchReviewPage.mockResolvedValue(page([{ ...review("r", 1, ago(1000), ago(15 * DAY)), replied: true }]));
    await run();
    expect(await notices()).toEqual([]);
  });

  it("before the copy was first whole, nothing; with the switch off, nothing", async () => {
    await prisma.googleReview.create({ data: { workspaceId: ws, brandId: B, locationId: LOC, reviewId: "r", rating: 1, createTime: ago(1000), updateTime: ago(1000) } });
    const s = await source();
    vi.stubEnv("GOOGLE_BUSINESS_SYNC_ENABLED", "");
    expect(await ringLowReviews(s, ago(DAY))).toBe(0);
    expect((await prisma.googleReview.findFirstOrThrow()).alertedAt).toBeNull();
    expect(await notices()).toEqual([]);
  });

  it("another location's rows are left alone", async () => {
    const s = await synced(DAY, []);
    await prisma.googleReview.create({ data: { workspaceId: ws, brandId: B, locationId: "accounts/1/locations/9", reviewId: "r", rating: 1, createTime: ago(1000), updateTime: ago(1000) } });
    expect(await ringLowReviews(s, ago(DAY))).toBe(0);
    expect((await prisma.googleReview.findFirstOrThrow()).alertedAt).toBeNull();
  });
});

describe("failures", () => {
  it("a bell error doesn't fail the sync: the run is still recorded complete, the warning has a fixed text", async () => {
    await synced(DAY, []);
    google.fetchReviewPage.mockResolvedValue(page([review("r", 1, ago(1000))]));
    fail.once = true;
    await run();
    const s: DataSource = await source();
    expect([s.status, (s.lastResult as { reason: unknown }).reason]).toEqual(["ACTIVE", null]);
    expect(console.warn).toHaveBeenCalledWith("[data] afterRun failed", "GOOGLE_BUSINESS", B, "google business review bell failed");
    // Left unmarked: the next run rings it.
    google.fetchReviewPage.mockResolvedValue(page([review("r", 1, ago(1000))]));
    await run();
    expect((await forOwner()).length).toBe(1);
  });
});
