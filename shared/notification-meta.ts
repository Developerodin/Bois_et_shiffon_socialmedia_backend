import type { WorkflowNoticeEvent } from "./contract/content-workflow";
import type { DataSourceKind } from "./data-sources";

/**
 * What kind of notice it is, for its icon and tone in the bell: done well (success), waiting on the person (action),
 * something broke (error), worth knowing (info), or something just happened (activity).
 */
export const NOTIFICATION_CATEGORIES = ["success", "action", "error", "info", "activity"] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];
/** The one thing a notice offers: its words and where it opens (an app path). */
export type NotificationAction = { label: string; href: string };

/** Where an ACCOUNT_PROBLEM is shown and fixed: the account's row in Connections, or a sync's own page. */
export type ProblemPlace = "CONNECTIONS" | "PRODUCTS" | DataSourceKind;
const PROBLEM_PAGE: Record<Exclude<ProblemPlace, "CONNECTIONS">, string> = {
  PRODUCTS: "/products",
  META_ADS: "/ads?tab=ads",
  GOOGLE_ADS: "/ads?tab=google-ads",
  SEARCH_CONSOLE: "/performance?tab=search",
  POST_METRICS: "/performance?tab=posts",
  SHOPIFY_ORDERS: "/performance?tab=sales",
  SHOPIFY_QUOTES: "/crm?tab=quotes",
  GOOGLE_BUSINESS: "/performance?tab=business-profile",
};

/** The few notice fields the mapping reads; the stored kind and the workflow's stored event, never the text. */
export type NotificationMetaInput = {
  kind: string;
  count: number;
  taskId: string | null;
  workflow: { id: string; event: WorkflowNoticeEvent; count: number } | null;
  alert: { kind?: string; seoUrl?: string } | null;
  /** AD_ALERT notices: the platform that raised it (the newest of a group); Meta when left out. */
  adPlatform?: string | null;
  /** POST_DATE notices: the post whose date changed (optional: older callers don't send it). */
  postDate?: { itemId: string } | null;
  /** PUBLISH_PROBLEM notices: the post auto-publish couldn't book (optional: older callers don't send it). */
  publishProblem?: { itemId: string } | null;
  /** ACCOUNT_PROBLEM notices: whose account, where it is fixed, and whether it is (optional: older callers don't send it). */
  problem?: { provider: string; place: ProblemPlace; fixedAt: string | null } | null;
  /** REVIEW_ALERT notices: the Google review it is about (optional: older callers don't send it). */
  review?: { reviewId: string } | null;
  /** POST_NOTICE notices: what happened on which post (optional: older callers don't send it). */
  postNotice?: { event: string; itemId: string } | null;
};

/**
 * The post notices that are one bell line per project, counting its posts, and the calendar filter that line opens. All
 * others are a line each. The server groups by these (server/notifications/list.ts) and marks a line read by its event.
 */
const GROUP_FILTER = { waiting: "cf_status=awaiting", check: "cf_status=toWrite&cf_need=blocked", ready: "cf_status=approved" } as const;
export const GROUPED_POST_EVENTS = Object.keys(GROUP_FILTER) as (keyof typeof GROUP_FILTER)[];
const POST_CATEGORY: Record<string, NotificationCategory> = { message: "action", waiting: "action", check: "action", ready: "action", changes: "action", approved: "success" };

const q = encodeURIComponent;
/** The task list a group of task notices opens: review requests Approvals, overdue Overdue, the rest My tasks. */
const groupView = (kind: string) => (kind === "REVIEW_REQUESTED" ? "approvals" : kind === "TASK_OVERDUE" ? "overdue" : "mine");

const TASK_CATEGORY: Record<string, NotificationCategory> = {
  TASK_ASSIGNED: "action",
  REVIEW_REQUESTED: "action",
  TASK_OVERDUE: "action",
  TASK_RECHECK: "action",
  TASK_CHANGES_REQUESTED: "action",
  TASK_APPROVED: "success",
};

/** A workflow event's category and action label. Drafts waiting for approval need action; finished with none waiting is success. */
function workflowMeta(event: WorkflowNoticeEvent, count: number): { category: NotificationCategory; label: string } {
  switch (event) {
    case "started":
      return { category: "activity", label: "View workflow" };
    case "ideas":
      return { category: "action", label: "Review ideas" };
    case "plan":
      return { category: "action", label: "Review plan" };
    case "briefs":
      return { category: "action", label: "Review briefs" };
    case "drafts":
      return count ? { category: "action", label: "Review drafts" } : { category: "success", label: "View workflow" };
    case "blocked":
      return { category: "action", label: "Fix issues" };
    case "failed":
      return { category: "error", label: "View error" };
    case "attention":
      return { category: "action", label: "View workflow" };
    case "cancelled":
      return { category: "activity", label: "View workflow" };
    default:
      // An event this build doesn't know (a newer server wrote it): still a row with a way in, never an error.
      return { category: "activity", label: "View workflow" };
  }
}

/**
 * A notice's category and its one action, from its stored kind and (WORKFLOW) its stored event. The list endpoint
 * returns both, so the bell never guesses. Workflow actions open the workflow on the calendar (`?workflow=`, which
 * opens its dialog at the stage it waits on); a notice stores no post id, so "Fix issues" opens the workflow too.
 * A SEO alert's link is shown by the web only with the `data` flag. A grouped task notice opens its task list.
 */
export function notificationMeta(n: NotificationMetaInput): { category: NotificationCategory; action: NotificationAction | null } {
  if (n.kind === "WORKFLOW" && n.workflow) {
    const m = workflowMeta(n.workflow.event, n.workflow.count);
    return { category: m.category, action: { label: m.label, href: `/calendar?workflow=${q(n.workflow.id)}` } };
  }
  if (n.kind === "WORKFLOW") return { category: "activity", action: null };
  if (n.kind === "AD_ALERT") return { category: "info", action: { label: "View insights", href: `/ads?tab=${n.adPlatform === "GOOGLE" ? "google-ads" : "ads"}` } };
  if (n.kind === "SEO_ALERT") {
    const href = n.count === 1 && n.alert?.seoUrl ? `/performance/url?u=${q(n.alert.seoUrl)}` : "/performance?tab=search";
    return { category: "info", action: { label: "View insights", href } };
  }
  // A date change on an approved or scheduled post: one opens the post over the calendar (the bell switches to its
  // brand first, as for every notice), a group opens the calendar.
  if (n.kind === "POST_DATE") {
    if (n.count > 1) return { category: "activity", action: { label: "Open calendar", href: "/calendar" } };
    return { category: "activity", action: n.postDate?.itemId ? { label: "Open post", href: `/calendar?post=${q(n.postDate.itemId)}` } : null };
  }
  // Auto-publish couldn't book an approved post: one opens the post, a group the calendar.
  if (n.kind === "PUBLISH_PROBLEM") {
    if (n.count > 1) return { category: "error", action: { label: "Open calendar", href: "/calendar" } };
    return { category: "error", action: n.publishProblem?.itemId ? { label: "Open post", href: `/calendar?post=${q(n.publishProblem.itemId)}` } : null };
  }
  // A post's message or step opens its post, also for an event this build doesn't know. Several of a step open the
  // calendar's list of them: Month would show only the one month.
  if (n.kind === "POST_NOTICE") {
    const category = POST_CATEGORY[n.postNotice?.event ?? ""] ?? "activity";
    const filter = GROUP_FILTER[n.postNotice?.event as keyof typeof GROUP_FILTER];
    if (n.count > 1 && filter) return { category, action: { label: "Open calendar", href: `/calendar?${filter}&view=list` } };
    return { category, action: n.postNotice?.itemId ? { label: "Open post", href: `/calendar?post=${q(n.postNotice.itemId)}` } : null };
  }
  // Future posts on a channel that isn't connected: the people who can reconnect it open the channels (/social marks the row).
  if (n.kind === "CHANNEL_DISCONNECTED") return { category: "action", action: { label: "Open channels", href: "/social" } };
  // A Google review at 1–2 stars: one opens the reviews page on that review (ringed, or "Load more" to find it), a group the page.
  if (n.kind === "REVIEW_ALERT") {
    const id = n.count === 1 ? n.review?.reviewId : null;
    return { category: "action", action: id ? { label: "Open review", href: `/reviews?review=${q(id)}` } : { label: "Open reviews", href: "/reviews" } };
  }
  // Review replies drafted and waiting, or drafts that couldn't be written (counts only): the reviews page.
  if (n.kind === "REVIEW_REPLY") return { category: "action", action: { label: "Open reviews", href: "/reviews" } };
  // A connection or a sync that fails: `?problem=` names the provider whose row Connections points at.
  if (n.kind === "ACCOUNT_PROBLEM") {
    const category = n.problem?.fixedAt ? "success" : "action";
    if (!n.problem) return { category, action: null };
    const { place, provider } = n.problem;
    return { category, action: place === "CONNECTIONS" ? { label: "Open Connections", href: `/connections?problem=${q(provider)}` } : { label: n.problem.fixedAt ? "Open" : "See what to do", href: PROBLEM_PAGE[place] ?? "/connections" } };
  }
  const category = TASK_CATEGORY[n.kind] ?? "activity";
  if (!n.taskId) return { category, action: null };
  return n.count > 1
    ? { category, action: { label: "Open tasks", href: `/tasks?view=${groupView(n.kind)}` } }
    : { category, action: { label: "Open task", href: `/tasks?task=${q(n.taskId)}` } };
}
