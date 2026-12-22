import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
const google = vi.hoisted(() => ({ fetchLiveReview: vi.fn(), putReviewReply: vi.fn() }));
vi.mock("@/server/data/google-business", async (orig) => ({ ...(await orig<object>()), ...google }));

import type { ReviewReply } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { ensureSystemRoles } from "@/server/auth/permissions";
import { encryptCredentials } from "@/server/crypto/credentials";
import { type CopiedReview, type LiveReview, type ReplyOutcome } from "@/server/data/google-business";
import { onReviewReplyCheckFailure, runReviewReply, runReviewReplyCheck, settleWalkedReplies, sweepStuckReplies } from "@/server/google/review-replies";
import { CONSENT_TEXT, CONSENT_VERSION, readReplySettings, updateReplySettings } from "@/server/google/review-reply-settings";
import { PUT as replyBox } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/google/reviews/[reviewId]/reply/route";

/**
 * Owner answers 2026-12-22: the person who sent a reply from the reply box gets one counts-only notice when it later
 * fails or Google rejects it (a failure in their own request shows in the box instead); and the consent text comes
 * from the server, in the brand's language.
 */
const B = "sn-a";
const B2 = "sn-b";
const LOC = "accounts/1/locations/9";
const DAY = 86_400_000;
const TEXT = "Merci beaucoup pour votre visite !";
const ago = (ms: number) => new Date(Date.now() - ms);
let ws: string;
const users: Record<"owner" | "replier" | "reader", string> = { owner: "", replier: "", reader: "" };
const as = (k: keyof typeof users) => (who.userId = users[k]);

const live = (extra: Partial<LiveReview> = {}): LiveReview => ({ reviewId: "r1", rating: 5, text: "Super", displayName: "Marie", updateTime: new Date("2026-12-20T10:00:00Z"), reply: null, ...extra });
const sent = (state = "PENDING"): ReplyOutcome => ({ kind: "sent", reply: { comment: TEXT, updateTime: new Date().toISOString(), reviewReplyState: state } });
const copy = (reviewId = "r1") =>
  prisma.googleReview.create({ data: { workspaceId: ws, brandId: B, locationId: LOC, reviewId, rating: 5, createTime: ago(DAY), updateTime: new Date("2026-12-20T10:00:00Z"), replied: false } });
const row = (data: Partial<ReviewReply> = {}) =>
  prisma.reviewReply.create({
    data: { workspaceId: ws, brandId: B, locationId: LOC, reviewId: "r1", reviewCreateTime: ago(DAY), reviewUpdateTime: new Date("2026-12-20T10:00:00Z"), rating: 5, status: "UNKNOWN", mode: "MANUAL", attempt: 3, draft: TEXT, decidedBy: users.replier, ...data } as never,
  });
const reload = (id: string) => prisma.reviewReply.findUniqueOrThrow({ where: { id } });
const notices = () => prisma.notification.findMany({ where: { kind: "REVIEW_REPLY" }, select: { userId: true, data: true, brandId: true } });
const doReply = (comment: string) =>
  replyBox(
    new Request(`http://x/api/v1/workspaces/${ws}/brands/${B}/google/reviews/r1/reply`, { method: "PUT", body: JSON.stringify({ comment }), headers: { "content-type": "application/json" } }),
    { params: Promise.resolve({ workspaceId: ws, brandId: B, reviewId: "r1" }) },
  );
const walked = (reviewId: string): CopiedReview => ({ reviewId, rating: 5, createTime: ago(DAY), updateTime: ago(DAY), replied: false, replyUpdateTime: ago(60_000), replyState: "REJECTED" });

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-review-reply-sender-notice" } })).id;
  await ensureSystemRoles(ws);
  await prisma.brand.create({ data: { id: B, workspaceId: ws, slug: B, displayName: "Bois et Chiffons", profile: { create: { locales: ["fr"], timeZone: "Europe/Paris" } } } });
  await prisma.brand.create({ data: { id: B2, workspaceId: ws, slug: B2, displayName: "Other", profile: { create: { locales: ["en", "fr"], timeZone: "Europe/London" } } } });
  const owner = await prisma.role.findFirstOrThrow({ where: { workspaceId: ws, slug: "owner" } });
  const replier = await prisma.role.create({ data: { workspaceId: ws, slug: "replier", name: "Replier", permissions: ["brand.read", "inbox.read", "publish.execute"] } });
  const reader = await prisma.role.create({ data: { workspaceId: ws, slug: "reader", name: "Reader", permissions: ["brand.read", "inbox.read"] } });
  for (const [k, roleId] of [["owner", owner.id], ["replier", replier.id], ["reader", reader.id]] as const) {
    users[k] = (await prisma.user.create({ data: { email: `${k}@review-reply-sender-notice.test`, name: k } })).id;
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: users[k], roleId } });
  }
});

beforeEach(async () => {
  vi.clearAllMocks();
  for (const m of [google.fetchLiveReview, google.putReviewReply]) m.mockReset();
  vi.stubEnv("GOOGLE_REVIEW_REPLIES_ENABLED", "true");
  for (const t of ["reviewReply", "reviewReplySettings", "googleReview", "notification", "job", "integrationConnection", "rateLimitBucket", "auditEvent", "transientEntry"] as const) {
    await (prisma[t] as unknown as { deleteMany: (a: object) => Promise<unknown> }).deleteMany({});
  }
  await prisma.integrationConnection.create({
    data: { workspaceId: ws, brandId: B, provider: "GOOGLE_BUSINESS", externalAccountId: LOC, displayName: "Shop", scopes: [],
      encryptedCredentials: encryptCredentials({ accessToken: "ya29.test", refreshToken: "rt" }), credentialKeyVersion: 1, connectedByUserId: users.owner, tokenExpiresAt: new Date(Date.now() + 365 * DAY) },
  });
  await prisma.reviewReplySettings.create({ data: { workspaceId: ws, brandId: B, mode: "APPROVAL", since: ago(DAY) } });
  google.fetchLiveReview.mockResolvedValue(live());
  google.putReviewReply.mockResolvedValue(sent());
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.unstubAllEnvs());

describe("the reply box sender's notice", () => {
  it("202 pending, then not found after the resend → FAILED unknown and one counts-only notice to the sender only", async () => {
    await copy();
    google.putReviewReply.mockResolvedValueOnce({ kind: "unknown" });
    as("replier");
    expect((await doReply(TEXT)).status).toBe(202);
    const r = await prisma.reviewReply.findFirstOrThrow({ where: { reviewId: "r1" } });
    expect(await notices()).toHaveLength(0);
    // The claim's check: nothing on Google → one resend; it isn't confirmed either; its check → FAILED unknown.
    await runReviewReplyCheck({ rowId: r.id, attempt: 1, checkNo: 1 });
    expect(await reload(r.id)).toMatchObject({ status: "APPROVED", attempt: 2 });
    google.putReviewReply.mockResolvedValueOnce({ kind: "unknown" });
    await runReviewReply({ rowId: r.id, attempt: 2 });
    await runReviewReplyCheck({ rowId: r.id, attempt: 3, checkNo: 1 });
    expect(await reload(r.id)).toMatchObject({ status: "FAILED", reason: "unknown" });
    expect(await notices()).toEqual([{ userId: users.replier, brandId: B, data: { event: "problems", count: 1 } }]);
  });

  it("202 pending, then the check finds it rejected by Google → one notice to the sender", async () => {
    const r = await row();
    google.fetchLiveReview.mockResolvedValueOnce(live({ reply: { comment: TEXT, state: "REJECTED", policyViolation: null } }));
    await runReviewReplyCheck({ rowId: r.id, attempt: 3, checkNo: 1 });
    expect(await reload(r.id)).toMatchObject({ status: "FAILED", reason: "rejected", googleState: "REJECTED" });
    expect(await notices()).toEqual([{ userId: users.replier, brandId: B, data: { event: "problems", count: 1 } }]);
  });

  it("the check's failure hook → FAILED unknown and a notice to the sender", async () => {
    const r = await row();
    await onReviewReplyCheckFailure({ rowId: r.id, attempt: 3, checkNo: 1 });
    expect(await reload(r.id)).toMatchObject({ status: "FAILED", reason: "unknown" });
    expect((await notices()).map((n) => n.userId)).toEqual([users.replier]);
  });

  it("rejected later by Google's moderation (the walk): each sender gets their own count; automatic replies still tell every replier", async () => {
    await row({ reviewId: "m1", status: "POSTED", googleState: "PENDING" });
    await row({ reviewId: "m2", status: "POSTED", googleState: "PENDING" });
    await row({ reviewId: "m3", status: "POSTED", googleState: "PENDING", decidedBy: users.owner });
    await settleWalkedReplies({ workspaceId: ws, brandId: B, externalId: LOC }, [walked("m1"), walked("m2"), walked("m3")]);
    const got = await notices();
    expect(got).toHaveLength(2);
    expect(got).toEqual(expect.arrayContaining([
      { userId: users.replier, brandId: B, data: { event: "problems", count: 2 } },
      { userId: users.owner, brandId: B, data: { event: "problems", count: 1 } },
    ]));

    await prisma.notification.deleteMany({});
    await row({ reviewId: "a1", status: "POSTED", googleState: "PENDING", mode: "AUTO", decidedBy: null });
    await settleWalkedReplies({ workspaceId: ws, brandId: B, externalId: LOC }, [walked("a1")]);
    expect((await notices()).map((n) => n.userId).sort()).toEqual([users.owner, users.replier].sort());
  });

  it("the daily sweep: a person's stuck reply → FAILED unknown and a notice to its sender", async () => {
    const r = await row({ status: "POSTING" });
    await prisma.$executeRaw`UPDATE "ReviewReply" SET "updatedAt" = now() - interval '25 hours' WHERE id = ${r.id}`;
    await sweepStuckReplies();
    expect(await reload(r.id)).toMatchObject({ status: "FAILED", reason: "unknown" });
    expect(await notices()).toEqual([{ userId: users.replier, brandId: B, data: { event: "problems", count: 1 } }]);
  });

  it("no notice when the failure showed in the box (refused, or rejected in Google's answer), or the sender can't send replies any more", async () => {
    await copy();
    as("replier");
    google.putReviewReply.mockResolvedValueOnce({ kind: "refused", status: 400 });
    expect((await doReply(TEXT)).status).toBe(502);
    await prisma.reviewReply.deleteMany({});
    google.putReviewReply.mockResolvedValueOnce(sent("REJECTED"));
    expect((await doReply(TEXT)).status).toBe(200);
    expect(await prisma.reviewReply.findFirstOrThrow({ where: { reviewId: "r1" } })).toMatchObject({ status: "FAILED", reason: "rejected" });
    expect(await notices()).toHaveLength(0);

    // Sent by someone who has since lost publish.execute: nothing.
    const r = await row({ reviewId: "gone-key", decidedBy: users.reader });
    await onReviewReplyCheckFailure({ rowId: r.id, attempt: 3, checkNo: 1 });
    expect(await reload(r.id)).toMatchObject({ status: "FAILED" });
    expect(await notices()).toHaveLength(0);
  });
});

describe("the consent text comes from the server, in the brand's language", () => {
  it("a French brand reads the French text, another brand the English one, both under the current version", async () => {
    expect((await readReplySettings({ workspaceId: ws, brandId: B })).consentText).toEqual({ version: CONSENT_VERSION, text: CONSENT_TEXT.fr, language: "fr", approved: true });
    expect((await readReplySettings({ workspaceId: ws, brandId: B2 })).consentText).toEqual({ version: CONSENT_VERSION, text: CONSENT_TEXT.en, language: "en", approved: true });
  });

  it("consenting records the version and the language shown; consent to the draft version 1 is refused", async () => {
    const s = await readReplySettings({ workspaceId: ws, brandId: B });
    await expect(updateReplySettings({ workspaceId: ws, brandId: B, userId: users.owner }, { version: s.version, consent: true, consentVersion: 1 })).rejects.toMatchObject({ status: 409 });
    const after = await updateReplySettings({ workspaceId: ws, brandId: B, userId: users.owner }, { version: s.version, consent: true, consentVersion: CONSENT_VERSION });
    expect(after.consent).toMatchObject({ valid: true, version: CONSENT_VERSION });
    expect(after.consentText.language).toBe("fr");
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "google.review.autoreply_consent" } });
    expect(audit.metadata).toEqual({ given: true, version: CONSENT_VERSION, language: "fr" });
  });
});
