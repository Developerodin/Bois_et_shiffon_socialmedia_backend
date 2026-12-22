import { z } from "zod";
import { contentLanguageOf } from "@/server/research/brand-summary";
import type { IntegrationConnection } from "@prisma/client";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { prisma } from "@/server/db/prisma";
import { cachedRead, forgetRead, READ_TTL_MS, readKey } from "@/server/db/read-cache";
import { PAGE_TOKEN, REVIEW_ID, reviewsUrl } from "@/server/data/google-business";
import { businessApis, businessSyncEnabled } from "@/server/integrations/google-business-api";
import { addressLine, call, ProviderError, type StorefrontAddress } from "@/server/integrations/providers";
import { accessToken, markReconnect, renewed } from "@/server/services/connections";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";
import { ownMediaKey, PublishingError } from "@/server/services/publishing";
import { signedMediaUrl } from "@/server/storage/media";
import type { AccountProblemId } from "@/shared";

/**
 * Google Business Profile for the mobile Google Growth and Reviews screens. Read live from Google on every open; nothing
 * is stored but the connection. Replies and posts go out only from an explicit tap, and are audited with their text.
 * ponytail: live reads, no cache, capped per brand (READS_PER_MIN) so one brand can't spend the project's shared
 * Business Profile quota (~300 req/min). Add a 30-60 s cache when many brands use this at once.
 */
type Scope = { workspaceId: string; brandId: string; userId: string };

const READS_PER_MIN = 30;
const WRITES_PER_HOUR = 30;

export const businessConnection = (scope: Pick<Scope, "workspaceId" | "brandId">) =>
  prisma.integrationConnection.findFirst({
    // The first connected location. The website connects one (services/login-choice.ts); the phone app's connect, and
    // brands from before that, can have several.
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, provider: "GOOGLE_BUSINESS", status: "ACTIVE" },
    orderBy: { createdAt: "asc" },
  });

export async function limit(scope: Pick<Scope, "brandId">, kind: "read" | "write") {
  const [max, windowMs] = kind === "read" ? [READS_PER_MIN, 60_000] : [WRITES_PER_HOUR, 3_600_000];
  if (!(await hitRateLimit(`google:${kind}:${scope.brandId}`, max, windowMs)).allowed) {
    throw new PublishingError(kind === "read" ? "Google is being asked too often. Wait a minute and try again." : "That's a lot of Google updates this hour. Try again later.", 429);
  }
}

/**
 * Google's name for a 403 that is the account's, from its docs (ErrorInfo), not checked on a real one. With no name it is
 * the profile's access; any other name (the API off in our project, a limit) marks nothing.
 */
const REFUSED: Record<string, AccountProblemId> = { ACCESS_TOKEN_SCOPE_INSUFFICIENT: "google-scope-missing", forbidden: "google-business-access" };

/** Google's own error text stays in the logs (it can name the cloud project and quotas); people get a fixed message. */
export async function google<T>(conn: IntegrationConnection, url: string, init?: { method: string; body: unknown }): Promise<T> {
  let token = await accessToken(conn);
  const ask = () =>
    call<T>(url, {
      method: init?.method ?? "GET",
      headers: { authorization: `Bearer ${token}`, ...(init ? { "content-type": "application/json" } : {}) },
      body: init ? JSON.stringify(init.body) : undefined,
    });
  try {
    // A 401 refuses the hour's access, and nothing was done: renewed, and asked once more. Only Google refusing to renew
    // marks the account (renewed); refused again, it is "didn't answer".
    return await ask().catch(async (e: unknown) => {
      if (!(e instanceof ProviderError) || e.status !== 401) throw e;
      token = await renewed(conn, token);
      return ask();
    });
  } catch (e) {
    if (e instanceof ReconnectNeeded) throw new PublishingError(`Google access to ${conn.displayName} was removed. Reconnect it in Business → Connections.`, 409);
    if (!(e instanceof ProviderError)) throw e;
    console.error("[google-business]", url.replace(/\?.*/, ""), e.message);
    const status = e.status;
    if (status === 429) throw new PublishingError("Google is busy. Try again in a minute.", 503);
    // Only the location's own details, which anyone managing the profile may read: another call's 403 can be about that call.
    // And only in Google's own error (it has a code): a proxy's page says nothing about the account.
    const gone = status === 403 && e.code !== undefined && url.startsWith(businessApis().info) ? (e.reason ? REFUSED[e.reason] : "google-business-access") : undefined;
    if (gone) await markReconnect(conn.id, gone, undefined, token);
    if (status === 403) throw new PublishingError("Google refused: this account can't manage this Business Profile any more.", 502);
    if (status === 404) throw new PublishingError("Google couldn't find this any more. Refresh and try again.", 404);
    if (status === 400) throw new PublishingError("Google didn't accept this. If your business isn't verified on Google yet, verify it first.", 502);
    throw new PublishingError("Google didn't answer. Try again in a moment.", 502);
  }
}

const locationId = (conn: IntegrationConnection) => conn.externalAccountId.split("/").slice(2).join("/"); // locations/2

async function requireConnection(scope: Scope) {
  const conn = await businessConnection(scope);
  if (!conn) throw new PublishingError("Connect your Google Business Profile first.", 409);
  return conn;
}

/** After Google accepted: a failed audit write is logged, never turned into an error (a retry would post twice). */
async function audit(scope: Scope, conn: IntegrationConnection, action: string, metadata: Record<string, unknown>) {
  await prisma.auditEvent
    .create({
      data: { workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId, action, entityType: "IntegrationConnection", entityId: conn.id, metadata: { location: conn.externalAccountId, ...metadata } as object },
    })
    .catch((e: unknown) => console.error("[google-business] audit failed", action, e));
}

async function location(conn: IntegrationConnection) {
  return google<{
    title?: string;
    websiteUri?: string;
    storefrontAddress?: StorefrontAddress;
    regularHours?: { periods?: unknown[] };
    metadata?: { newReviewUri?: string; hasVoiceOfMerchant?: boolean };
  }>(conn, `${businessApis().info}/${locationId(conn)}?readMask=title,websiteUri,storefrontAddress,regularHours,metadata`);
}

/** G13/G14 header + Profile tab: the location's public details, and whether the review link is ready. */
export async function businessProfile(scope: Scope) {
  const conn = await businessConnection(scope);
  if (!conn) return { connected: false as const };
  await limit(scope, "read");
  const loc = await location(conn);
  return {
    connected: true as const,
    name: loc.title ?? conn.displayName,
    address: addressLine(loc.storefrontAddress),
    website: loc.websiteUri ?? null,
    hasHours: !!loc.regularHours?.periods?.length,
    /** The link to send customers so they land on "Write a review". Null until Google verifies the profile. */
    reviewUrl: loc.metadata?.newReviewUri ?? null,
    verified: loc.metadata?.hasVoiceOfMerchant ?? false,
  };
}

const STARS = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 } as Record<string, number>;

/**
 * A review Google translated carries both texts: "(Translated by Google) …\n\n(Original)\n…" or the original first with
 * "\n\n(Translated by Google)\n…" after it. Keep the person's own words.
 */
export function originalReviewText(comment: string) {
  const original = comment.match(/\(Original\)\s*([\s\S]*)$/);
  if (original) return original[1].trim();
  return comment.split(/\n\n\(Translated by Google\)/)[0].trim();
}

/**
 * Reviews screen: newest first, with the business's reply when there is one. Page 1 is cached 45 s per brand. With
 * GOOGLE_BUSINESS_SYNC_ENABLED on, the answer also carries `nextCursor` (Google's page token) and `cursor` reads that
 * page: no location read there. A later page Google refuses or doesn't answer is a 409 "reload": its token may have
 * died, and page 1 then shows the real error.
 * A later page is not cached: it holds reviewers' names and texts, and an expired cache row stays in Postgres until the
 * daily prune. Load more is one tap per page and goes through the read limit (READS_PER_MIN).
 */
export function businessReviews(scope: Scope, cursor?: string | null): Promise<ReviewsAnswer> {
  if (!cursor) return cachedRead(readKey.googleReviews(scope.brandId), READ_TTL_MS, () => loadReviews(scope));
  return loadReviews(scope, cursor);
}

/** Google's moderation of a reply (v4 ReviewReply.reviewReplyState). */
export type ReplyState = "PENDING" | "APPROVED" | "REJECTED";
export type ReviewReplyDto = {
  comment: string;
  updatedAt: string;
  /** Google's reviewReplyState; null when Google sends none or one we don't know. */
  state: ReplyState | null;
  /** Google's policyViolation (e.g. "REPETITIVE") when the reply is REJECTED; null otherwise. Google adds new values. */
  policyViolation: string | null;
};
export type ReviewDto = { id: string; author: string | null; rating: number | null; comment: string; createdAt: string; reply: ReviewReplyDto | null };
/**
 * GET google/reviews. Page 1 (no cursor) carries Google's totals and the profile card's details; a later page carries
 * none of them (Google's numbers there aren't page 1's): keep page 1's. `nextCursor` only while the sync switch is on.
 */
export type ReviewsAnswer =
  | { connected: false; reviews: [] }
  | ({ connected: true; reviews: ReviewDto[]; nextCursor?: string | null } & (
      | {
          average: number | null;
          total: number;
          /** The link to send customers to "Write a review". Null until Google verifies the profile. */
          reviewUrl: string | null;
          /** The location's name and address, for the profile card (so it needs no GET google). */
          name: string;
          address: string | null;
          verified: boolean;
        }
      | Record<never, never>
    ));

type GoogleReply = { comment: string; updateTime: string; reviewReplyState?: string; policyViolation?: string };
type ReviewsPage = {
  averageRating?: number;
  totalReviewCount?: number;
  nextPageToken?: string;
  reviews?: { reviewId: string; reviewer?: { displayName?: string; isAnonymous?: boolean }; starRating?: string; comment?: string; createTime: string; reviewReply?: GoogleReply }[];
};

const REPLY_STATES = new Set<string>(["PENDING", "APPROVED", "REJECTED"]);
/** Google's enum words only (it is shown through a fixed text per reason, never as Google's own wording). */
const VIOLATION = /^[A-Z_]{1,64}$/;

export function toReplyDto(r: GoogleReply): ReviewReplyDto {
  const state = r.reviewReplyState && REPLY_STATES.has(r.reviewReplyState) ? (r.reviewReplyState as ReplyState) : null;
  const v = r.policyViolation;
  return {
    comment: r.comment,
    updatedAt: r.updateTime,
    state,
    policyViolation: state === "REJECTED" && v && VIOLATION.test(v) && v !== "POLICY_VIOLATION_UNSPECIFIED" ? v : null,
  };
}

async function loadReviews(scope: Scope, cursor?: string): Promise<ReviewsAnswer> {
  const conn = await businessConnection(scope);
  if (!conn) return { connected: false as const, reviews: [] };
  await limit(scope, "read");
  const page = cursor
    ? google<ReviewsPage>(conn, reviewsUrl(conn.externalAccountId, cursor)).catch((e: unknown) => {
        if (e instanceof PublishingError && e.status === 502) throw new PublishingError("The list changed or Google didn't answer. Reload to see the newest reviews.", 409);
        throw e;
      })
    : google<ReviewsPage>(conn, `${businessApis().v4}/${conn.externalAccountId}/reviews?pageSize=50&orderBy=updateTime%20desc`);
  // ponytail: newest 50 (Google's page maximum) a page; later pages only with the sync switch on.
  const [r, loc] = await Promise.all([page, cursor ? null : location(conn)]);
  const next = businessSyncEnabled() ? { nextCursor: r.nextPageToken && PAGE_TOKEN.test(r.nextPageToken) ? r.nextPageToken : null } : {};
  const first = loc
    ? {
        average: r.averageRating ?? null,
        total: r.totalReviewCount ?? 0,
        reviewUrl: loc.metadata?.newReviewUri ?? null,
        name: loc.title ?? conn.displayName,
        address: addressLine(loc.storefrontAddress),
        verified: loc.metadata?.hasVoiceOfMerchant ?? false,
      }
    : {};
  return {
    connected: true as const,
    ...first,
    reviews: (r.reviews ?? []).map((v) => ({
      id: v.reviewId,
      author: v.reviewer?.isAnonymous ? null : (v.reviewer?.displayName ?? null),
      rating: STARS[v.starRating ?? ""] ?? null,
      comment: originalReviewText(v.comment ?? ""),
      createdAt: v.createTime,
      reply: v.reviewReply ? toReplyDto(v.reviewReply) : null,
    })),
    ...next,
  };
}

/** Google keeps a reply of at most this many bytes (ReviewReply.comment). */
export const REPLY_MAX_BYTES = 4_096;
const TOO_LONG = "This reply is too long for Google. Shorten it and try again.";
export const ReplyRequest = z.object({ comment: z.string().trim().min(1).max(4000).refine((c) => Buffer.byteLength(c, "utf8") <= REPLY_MAX_BYTES, TOO_LONG) });

/** "Post reply" on a review: creates or replaces the business's public reply. Only from the person's tap. */
export async function replyToReview(scope: Scope, reviewId: string, comment: string) {
  if (!REVIEW_ID.test(reviewId)) throw new PublishingError("Unknown review", 404);
  // The route refuses this first (ReplyRequest, a validation problem); kept for other callers.
  if (Buffer.byteLength(comment, "utf8") > REPLY_MAX_BYTES) throw new PublishingError(TOO_LONG, 422);
  const conn = await requireConnection(scope);
  await limit(scope, "write");
  const r = await google<GoogleReply>(conn, `${businessApis().v4}/${conn.externalAccountId}/reviews/${reviewId}/reply`, { method: "PUT", body: { comment } });
  await forgetRead(readKey.googleReviews(scope.brandId));
  await audit(scope, conn, "google.review.replied", { reviewId, comment });
  return toReplyDto(r);
}

/** Posts tab: what's already on the profile. Cached 45 s per brand. */
export function businessPosts(scope: Scope) {
  return cachedRead(readKey.googlePosts(scope.brandId), READ_TTL_MS, () => loadPosts(scope));
}

async function loadPosts(scope: Scope) {
  const conn = await businessConnection(scope);
  if (!conn) return [];
  const r = await google<{ localPosts?: { name: string; summary?: string; state?: string; createTime: string; media?: { googleUrl?: string }[] }[] }>(
    conn,
    `${businessApis().v4}/${conn.externalAccountId}/localPosts?pageSize=10`,
  );
  return (r.localPosts ?? []).map((p) => ({
    id: p.name.split("/").pop()!,
    summary: p.summary ?? "",
    state: p.state ?? "LIVE",
    createdAt: p.createTime,
    photoUrl: p.media?.[0]?.googleUrl ?? null,
  }));
}

export const PostRequest = z.object({
  summary: z.string().trim().min(1).max(1500),
  photoKey: z.string().min(1).max(300).optional(),
});

/** "Publish post": a standard update with a "Learn more" button to the brand's website when it has one. */
export async function createPost(scope: Scope, input: z.infer<typeof PostRequest>) {
  if (input.photoKey && !ownMediaKey(scope, input.photoKey)) throw new PublishingError("Unknown image", 400);
  const conn = await requireConnection(scope);
  await limit(scope, "write");
  const profile = await prisma.brandProfile.findFirst({ where: { brandId: scope.brandId, workspaceId: scope.workspaceId }, select: { websiteUrl: true, locales: true } });
  const language = contentLanguageOf(profile?.locales) ?? "en";
  const post = await google<{ name: string }>(conn, `${businessApis().v4}/${conn.externalAccountId}/localPosts`, {
    method: "POST",
    body: {
      languageCode: language,
      topicType: "STANDARD",
      summary: input.summary,
      ...(profile?.websiteUrl ? { callToAction: { actionType: "LEARN_MORE", url: profile.websiteUrl } } : {}),
      // Google copies the photo when the post is created, so an hour-long link is enough.
      ...(input.photoKey ? { media: [{ mediaFormat: "PHOTO", sourceUrl: await signedMediaUrl(input.photoKey, 3600) }] } : {}),
    },
  });
  await forgetRead(readKey.googlePosts(scope.brandId));
  await audit(scope, conn, "google.post.created", { post: post.name, summary: input.summary, photoKey: input.photoKey ?? null });
}
