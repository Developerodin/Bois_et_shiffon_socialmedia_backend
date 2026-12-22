import type { StopReason } from "./ad-window";
import { googleFetch, type GoogleAccess, type GoogleFetchRules } from "./google-call";
import { businessApis } from "@/server/integrations/google-business-api";
import { CredentialsUnavailable } from "@/server/services/reconnect-needed";

/**
 * Google Business Profile client for the daily sync and the probe (server/data/google-business-sync.ts). Pure: it takes
 * an access pair and returns parsed rows; no database. Screens keep `google()` (server/google/business.ts) and share
 * the URL builders and parsers here.
 *
 * - Reviews (v4 `accounts/…/locations/…/reviews`, newest change first) are parsed to ids, stars, times and the reply's
 *   flag and state only: the reviewer's name, the review text and the reply text are dropped here and never leave.
 * - Daily numbers (Performance `locations/…:fetchMultiDailyMetricsTimeSeries`): the 7 raw values per day Google
 *   returned. A value Google leaves out is 0; a day it leaves out gives no row (a gap, never a zero).
 * - Answers (googleFetch with BUSINESS_RULES): 401 renewed once; 403, or a 404 on the location → "permission"; 429 →
 *   "rate_limited"; 5xx and network errors retried, then "failed"; any 400 → "failed". Logs hold our reason, the status
 *   and Google's status word only: never a URL, a token, a name or a text.
 */

/** The 7 daily series the Business Profile tab adds up into its 5 numbers. */
export const BUSINESS_METRICS = [
  "BUSINESS_IMPRESSIONS_DESKTOP_MAPS",
  "BUSINESS_IMPRESSIONS_DESKTOP_SEARCH",
  "BUSINESS_IMPRESSIONS_MOBILE_MAPS",
  "BUSINESS_IMPRESSIONS_MOBILE_SEARCH",
  "CALL_CLICKS",
  "BUSINESS_DIRECTION_REQUESTS",
  "WEBSITE_CLICKS",
] as const;
export type BusinessMetric = (typeof BUSINESS_METRICS)[number];
/** One day as Google gave it: the 7 raw values, no sums (what is stored and cached). */
export type BusinessDay = { day: string; values: Record<BusinessMetric, number> };

export class BusinessStop extends Error {
  constructor(readonly reason: StopReason, readonly code: string | null = null) {
    super(`google business ${reason}`);
  }
}

/** `accounts/<n>/locations/<n>`: the connection's externalAccountId, the only shape put into a v4 URL. */
export const LOCATION_PATH = /^accounts\/\d{1,30}\/locations\/\d{1,30}$/;
export const REVIEW_ID = /^[A-Za-z0-9_-]{1,300}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Google's page token as we pass it on: printable, at most this long. */
export const MAX_PAGE_TOKEN = 1_000;
export const PAGE_TOKEN = /^[\x21-\x7e]{1,1000}$/;

function checkedLocation(externalId: string) {
  if (!LOCATION_PATH.test(externalId)) throw new Error("google business: not a location");
  return externalId;
}

/** The v4 reviews page: 50 at a time, newest change first. */
export function reviewsUrl(externalId: string, pageToken?: string | null) {
  if (pageToken != null && !PAGE_TOKEN.test(pageToken)) throw new Error("google business: bad page token");
  const token = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "";
  return `${businessApis().v4}/${checkedLocation(externalId)}/reviews?pageSize=50&orderBy=updateTime%20desc${token}`;
}

/** The Performance read of the 7 series for `from`..`to` (inclusive days). `externalId` is the v4 path; Performance takes `locations/<n>`. */
export function metricsUrl(externalId: string, from: string, to: string) {
  if (!DAY.test(from) || !DAY.test(to)) throw new Error("google business: bad day");
  const location = checkedLocation(externalId).split("/").slice(2).join("/");
  const [fy, fm, fd] = from.split("-").map(Number);
  const [ty, tm, td] = to.split("-").map(Number);
  const q = new URLSearchParams();
  for (const m of BUSINESS_METRICS) q.append("dailyMetrics", m);
  for (const [k, v] of [["start_date.year", fy], ["start_date.month", fm], ["start_date.day", fd], ["end_date.year", ty], ["end_date.month", tm], ["end_date.day", td]] as const) {
    q.append(`dailyRange.${k}`, String(v));
  }
  return `${businessApis().performance}/${location}:fetchMultiDailyMetricsTimeSeries?${q}`;
}

const STARS: Record<string, number> = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };
const REPLY_STATES = new Set(["PENDING", "APPROVED", "REJECTED"]);
const time = (v: unknown) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v) : null);

export type CopiedReview = {
  reviewId: string;
  rating: number | null;
  createTime: Date;
  updateTime: Date;
  /** Google shows a reply that isn't REJECTED. */
  replied: boolean;
  replyUpdateTime: Date | null;
  replyState: "PENDING" | "APPROVED" | "REJECTED" | null;
};

/**
 * One v4 reviews page as the copy keeps it. Text, names and reply text are dropped; a review with an id or times we
 * can't read is left out (logged as a count by the caller).
 */
export function parseReviewPage(json: unknown): { reviews: CopiedReview[]; nextPageToken: string | null; skipped: number } {
  const body = (json ?? {}) as { reviews?: unknown; nextPageToken?: unknown };
  const reviews: CopiedReview[] = [];
  let skipped = 0;
  for (const r of Array.isArray(body.reviews) ? body.reviews : []) {
    const v = (r ?? {}) as { reviewId?: unknown; starRating?: unknown; createTime?: unknown; updateTime?: unknown; reviewReply?: { updateTime?: unknown; reviewReplyState?: unknown } | null };
    const createTime = time(v.createTime);
    const updateTime = time(v.updateTime) ?? createTime;
    if (typeof v.reviewId !== "string" || !REVIEW_ID.test(v.reviewId) || !createTime || !updateTime) {
      skipped++;
      continue;
    }
    const reply = v.reviewReply && typeof v.reviewReply === "object" ? v.reviewReply : null;
    const state = typeof reply?.reviewReplyState === "string" && REPLY_STATES.has(reply.reviewReplyState) ? (reply.reviewReplyState as CopiedReview["replyState"]) : null;
    reviews.push({
      reviewId: v.reviewId,
      rating: typeof v.starRating === "string" ? (STARS[v.starRating] ?? null) : null,
      createTime,
      updateTime,
      replied: !!reply && state !== "REJECTED",
      replyUpdateTime: reply ? time(reply.updateTime) : null,
      replyState: reply ? state : null,
    });
  }
  const token = typeof body.nextPageToken === "string" && PAGE_TOKEN.test(body.nextPageToken) ? body.nextPageToken : null;
  return { reviews, nextPageToken: token, skipped };
}

/** Google's enum words only (shown through a fixed text per reason, never as Google's own wording). */
const VIOLATION = /^[A-Z_]{1,64}$/;
const violationOf = (v: unknown) => (typeof v === "string" && VIOLATION.test(v) && v !== "POLICY_VIOLATION_UNSPECIFIED" ? v : null);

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
/** A v4 ReviewReply as Google sends it. */
export type GoogleReply = { comment: string; updateTime: string; reviewReplyState?: string; policyViolation?: string };

export function toReplyDto(r: GoogleReply): ReviewReplyDto {
  const state = r.reviewReplyState && REPLY_STATES.has(r.reviewReplyState) ? (r.reviewReplyState as ReplyState) : null;
  return { comment: r.comment, updatedAt: r.updateTime, state, policyViolation: state === "REJECTED" ? violationOf(r.policyViolation) : null };
}

const isMetric = (m: unknown): m is BusinessMetric => (BUSINESS_METRICS as readonly unknown[]).includes(m);
const zeros = () => Object.fromEntries(BUSINESS_METRICS.map((m) => [m, 0])) as Record<BusinessMetric, number>;

/** The Performance answer as one row per day seen in any series, oldest first; a missing value is 0, a missing day no row. */
export function parseDailyMetrics(json: unknown): BusinessDay[] {
  const days = new Map<string, Record<BusinessMetric, number>>();
  const groups = (json as { multiDailyMetricTimeSeries?: unknown } | null)?.multiDailyMetricTimeSeries;
  for (const g of Array.isArray(groups) ? groups : []) {
    const series = (g as { dailyMetricTimeSeries?: unknown } | null)?.dailyMetricTimeSeries;
    for (const s of Array.isArray(series) ? series : []) {
      const { dailyMetric, timeSeries } = (s ?? {}) as { dailyMetric?: unknown; timeSeries?: { datedValues?: unknown } };
      if (!isMetric(dailyMetric)) continue;
      const values = timeSeries?.datedValues;
      for (const dv of Array.isArray(values) ? values : []) {
        const { date, value } = (dv ?? {}) as { date?: { year?: unknown; month?: unknown; day?: unknown }; value?: unknown };
        const [y, m, d] = [date?.year, date?.month, date?.day];
        if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) continue;
        const day = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
        if (new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) continue;
        const n = typeof value === "string" || typeof value === "number" ? Number(value) : 0;
        const row = days.get(day) ?? zeros();
        row[dailyMetric] = Number.isSafeInteger(n) && n > 0 ? n : 0;
        days.set(day, row);
      }
    }
  }
  return [...days.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, values]) => ({ day, values }));
}

/** Google's status word in an error answer (PERMISSION_DENIED), for the log only. */
const statusWord = (body: unknown) => {
  const s = (body as { error?: { status?: unknown } } | null)?.error?.status;
  return typeof s === "string" && /^[A-Z_]{1,40}$/.test(s) ? s : null;
};

/** An HTTP answer as one of our outcomes (googleFetch's classify). */
export function classify(status: number, body: unknown): null | "auth" | "retry" | BusinessStop {
  if (status >= 200 && status < 300) return null;
  if (status === 401) return "auth";
  if (status === 403 || status === 404) return new BusinessStop("permission", statusWord(body));
  if (status === 429) return new BusinessStop("rate_limited", statusWord(body));
  if (status === 0 || status >= 500) return "retry";
  return new BusinessStop("failed", statusWord(body));
}

export const BUSINESS_RULES: GoogleFetchRules<BusinessStop> = {
  log: "[google-business]",
  classify,
  stop: (reason, code) => new BusinessStop(reason, code),
  codeOf: statusWord,
  // A reviews page or 28 days of 7 series is a few KB; this only stops a runaway answer.
  maxBytes: 2_000_000,
};

const GET = { method: "GET" };

/** One reviews page through googleFetch (renew, retries, fixed stops). */
export async function fetchReviewPage(access: GoogleAccess, externalId: string, pageToken: string | null, signal?: AbortSignal) {
  return parseReviewPage(await googleFetch(access, reviewsUrl(externalId, pageToken), GET, signal, BUSINESS_RULES));
}

/** The 7 series for `from`..`to`, one row per day Google returned. */
export async function fetchDailyMetrics(access: GoogleAccess, externalId: string, from: string, to: string, signal?: AbortSignal) {
  return parseDailyMetrics(await googleFetch(access, metricsUrl(externalId, from, to), GET, signal, BUSINESS_RULES));
}

/**
 * A review as the reply draft job reads it, live: with the text and the reviewer's display name, which stay in that
 * job's memory and are never written (plan §8.2, M1). The reply's text is not kept, only whether there is one and its
 * state.
 */
export type LiveReview = {
  reviewId: string;
  rating: number | null;
  /** Google's comment as given (a translated review carries both texts); "" when rating only. */
  text: string;
  displayName: string | null;
  updateTime: Date | null;
  /** The reply on Google: its text (to tell ours from another; memory only, like the review's) and state. */
  reply: { comment?: string; state: CopiedReview["replyState"]; policyViolation?: string | null } | null;
};

function parseLiveReview(r: unknown): LiveReview | null {
  const v = (r ?? {}) as { reviewId?: unknown; starRating?: unknown; comment?: unknown; updateTime?: unknown; reviewer?: { displayName?: unknown; isAnonymous?: unknown } | null; reviewReply?: { comment?: unknown; reviewReplyState?: unknown; policyViolation?: unknown } | null };
  if (typeof v.reviewId !== "string" || !REVIEW_ID.test(v.reviewId)) return null;
  const reply = v.reviewReply && typeof v.reviewReply === "object" ? v.reviewReply : null;
  const state = typeof reply?.reviewReplyState === "string" && REPLY_STATES.has(reply.reviewReplyState) ? (reply.reviewReplyState as CopiedReview["replyState"]) : null;
  return {
    reviewId: v.reviewId,
    rating: typeof v.starRating === "string" ? (STARS[v.starRating] ?? null) : null,
    text: typeof v.comment === "string" ? v.comment : "",
    displayName: v.reviewer?.isAnonymous === true || typeof v.reviewer?.displayName !== "string" ? null : v.reviewer.displayName,
    updateTime: time(v.updateTime),
    reply: reply ? { comment: typeof reply.comment === "string" ? reply.comment : "", state, policyViolation: state === "REJECTED" ? violationOf(reply.policyViolation) : null } : null,
  };
}

/** One live reviews page (newest change first) with texts, for the draft job. */
export async function fetchLiveReviewPage(access: GoogleAccess, externalId: string, pageToken: string | null, signal?: AbortSignal) {
  const body = (await googleFetch(access, reviewsUrl(externalId, pageToken), GET, signal, BUSINESS_RULES)) as { reviews?: unknown; nextPageToken?: unknown } | null;
  const reviews = (Array.isArray(body?.reviews) ? body.reviews : []).map(parseLiveReview).filter((r): r is LiveReview => r !== null);
  const token = typeof body?.nextPageToken === "string" && PAGE_TOKEN.test(body.nextPageToken) ? body.nextPageToken : null;
  return { reviews, nextPageToken: token };
}

// For a single review a 404 is "the review is gone", not the location's permission.
const GET_ONE_RULES: GoogleFetchRules<BusinessStop> = { ...BUSINESS_RULES, classify: (status, body) => (status === 404 ? new BusinessStop("failed", "GONE") : classify(status, body)) };

/** One review live (v4 reviews.get), or null when Google says it is gone. */
export async function fetchLiveReview(access: GoogleAccess, externalId: string, reviewId: string, signal?: AbortSignal): Promise<LiveReview | null> {
  if (!REVIEW_ID.test(reviewId)) throw new Error("google business: bad review id");
  try {
    return parseLiveReview(await googleFetch(access, `${businessApis().v4}/${checkedLocation(externalId)}/reviews/${reviewId}`, GET, signal, GET_ONE_RULES));
  } catch (e) {
    if (e instanceof BusinessStop && e.code === "GONE") return null;
    throw e;
  }
}

/**
 * What a reply PUT came to (plan §8.4, C2). Retries are off: a PUT whose answer was lost may have landed, so only a
 * live read (the check job) may decide to send again.
 * - sent: 2xx with Google's reply; unknown: timeout, network, 5xx, an unreadable 2xx (it may have landed);
 * - refused: 400, 403 or another 4xx (nothing posted); gone: 404; reconnect: the login is gone, or 401 after a renew;
 * - busy: 429, or our own credentials couldn't be read (nothing sent).
 */
export type ReplyOutcome =
  | { kind: "sent"; reply: GoogleReply }
  | { kind: "unknown" }
  | { kind: "refused"; status: 400 | 403 }
  | { kind: "gone" }
  | { kind: "reconnect" }
  | { kind: "busy" };

const PUT_RULES: GoogleFetchRules<BusinessStop> = {
  ...BUSINESS_RULES,
  retries: 0,
  // Only reached when a 5xx or no answer ran out of retries (none here): "unknown".
  codeOf: () => "UNKNOWN",
  classify: (status, body) => {
    if (status >= 200 && status < 300) return null;
    if (status === 401) return "auth";
    if (status === 404) return new BusinessStop("failed", "GONE");
    if (status === 429) return new BusinessStop("rate_limited", statusWord(body));
    if (status === 0 || status >= 500) return "retry";
    return new BusinessStop("failed", status === 403 ? "REFUSED_403" : "REFUSED_400");
  },
};

/** One reply PUT (an upsert on Google's side), classified; never throws for Google's answers. */
export async function putReviewReply(access: GoogleAccess, externalId: string, reviewId: string, comment: string, signal?: AbortSignal): Promise<ReplyOutcome> {
  if (!REVIEW_ID.test(reviewId)) throw new Error("google business: bad review id");
  const url = `${businessApis().v4}/${checkedLocation(externalId)}/reviews/${reviewId}/reply`;
  try {
    const body = (await googleFetch(access, url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ comment }) }, signal, PUT_RULES)) as Partial<GoogleReply> | null;
    return { kind: "sent", reply: { comment: typeof body?.comment === "string" ? body.comment : comment, updateTime: typeof body?.updateTime === "string" ? body.updateTime : new Date().toISOString(), reviewReplyState: body?.reviewReplyState, policyViolation: body?.policyViolation } };
  } catch (e) {
    if (e instanceof CredentialsUnavailable) return { kind: "busy" };
    if (!(e instanceof BusinessStop)) return { kind: "unknown" };
    if (e.reason === "reconnect" || e.code === "unauthenticated_after_renew") return { kind: "reconnect" };
    if (e.reason === "rate_limited") return { kind: "busy" };
    if (e.code === "GONE") return { kind: "gone" };
    if (e.code === "REFUSED_400" || e.code === "REFUSED_403") return { kind: "refused", status: e.code === "REFUSED_403" ? 403 : 400 };
    return { kind: "unknown" };
  }
}
