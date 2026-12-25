import { NotificationKind } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { WORKFLOW_NOTICE_EVENTS, notificationMeta, type NotificationMetaInput, type ProblemPlace, type WorkflowNoticeEvent } from "@/shared";

const task = (kind: string, count = 1): NotificationMetaInput => ({ kind, count, taskId: "t 1", workflow: null, alert: null });
const flow = (event: WorkflowNoticeEvent, count = 2): NotificationMetaInput => ({ kind: "WORKFLOW", count: 1, taskId: null, workflow: { id: "w1", event, count }, alert: null });
const problem = (place: ProblemPlace, provider = "SHOPIFY", fixedAt: string | null = null): NotificationMetaInput => ({ kind: "ACCOUNT_PROBLEM", count: 1, taskId: null, workflow: null, alert: null, problem: { provider, place, fixedAt } });
const postNotice = (event: string): NotificationMetaInput => ({ kind: "POST_NOTICE", count: 1, taskId: null, workflow: null, alert: null, postNotice: { event, itemId: "p 1" } });
const wf = "/calendar?workflow=w1";

const cases: [string, NotificationMetaInput, string, { label: string; href: string } | null][] = [
  ["task assigned", task("TASK_ASSIGNED"), "action", { label: "Open task", href: "/tasks?task=t%201" }],
  ["review requested", task("REVIEW_REQUESTED"), "action", { label: "Open task", href: "/tasks?task=t%201" }],
  ["review requested, grouped", task("REVIEW_REQUESTED", 3), "action", { label: "Open tasks", href: "/tasks?view=approvals" }],
  ["task overdue", task("TASK_OVERDUE"), "action", { label: "Open task", href: "/tasks?task=t%201" }],
  ["task overdue, grouped", task("TASK_OVERDUE", 2), "action", { label: "Open tasks", href: "/tasks?view=overdue" }],
  ["task recheck", task("TASK_RECHECK"), "action", { label: "Open task", href: "/tasks?task=t%201" }],
  ["changes requested", task("TASK_CHANGES_REQUESTED"), "action", { label: "Open task", href: "/tasks?task=t%201" }],
  ["task approved", task("TASK_APPROVED"), "success", { label: "Open task", href: "/tasks?task=t%201" }],
  ["task assigned, grouped", task("TASK_ASSIGNED", 4), "action", { label: "Open tasks", href: "/tasks?view=mine" }],
  ["a task notice whose task is gone", { ...task("TASK_ASSIGNED"), taskId: null }, "action", null],
  ["ads alert", { kind: "AD_ALERT", count: 1, taskId: null, workflow: null, alert: {} }, "info", { label: "View insights", href: "/ads?tab=ads" }],
  ["SEO alert on one page", { kind: "SEO_ALERT", count: 1, taskId: null, workflow: null, alert: { seoUrl: "https://s.test/a b" } }, "info", { label: "View insights", href: "/performance/url?u=https%3A%2F%2Fs.test%2Fa%20b" }],
  ["SEO alerts grouped", { kind: "SEO_ALERT", count: 2, taskId: null, workflow: null, alert: { seoUrl: "https://s.test/a" } }, "info", { label: "View insights", href: "/performance?tab=search" }],
  ["workflow started", flow("started"), "activity", { label: "View workflow", href: wf }],
  ["ideas ready", flow("ideas"), "action", { label: "Review ideas", href: wf }],
  ["plan ready", flow("plan"), "action", { label: "Review plan", href: wf }],
  ["briefs ready", flow("briefs"), "action", { label: "Review briefs", href: wf }],
  ["drafts ready", flow("drafts"), "action", { label: "Review drafts", href: wf }],
  ["finished, no drafts waiting", flow("drafts", 0), "success", { label: "View workflow", href: wf }],
  ["drafts blocked", flow("blocked"), "action", { label: "Fix issues", href: wf }],
  ["step failed", flow("failed"), "error", { label: "View error", href: wf }],
  ["needs attention", flow("attention"), "action", { label: "View workflow", href: wf }],
  ["cancelled", flow("cancelled"), "activity", { label: "View workflow", href: wf }],
  ["post date changed", { kind: "POST_DATE", count: 1, taskId: null, workflow: null, alert: null, postDate: { itemId: "p 1" } }, "activity", { label: "Open post", href: "/calendar?post=p%201" }],
  ["post dates changed, grouped", { kind: "POST_DATE", count: 3, taskId: null, workflow: null, alert: null, postDate: { itemId: "p1" } }, "activity", { label: "Open calendar", href: "/calendar" }],
  ["a post date notice without its post", { kind: "POST_DATE", count: 1, taskId: null, workflow: null, alert: null }, "activity", null],
  ["auto-publish couldn't book a post", { kind: "PUBLISH_PROBLEM", count: 1, taskId: null, workflow: null, alert: null, publishProblem: { itemId: "p 1" } }, "error", { label: "Open post", href: "/calendar?post=p%201" }],
  ["auto-publish problems, grouped", { kind: "PUBLISH_PROBLEM", count: 2, taskId: null, workflow: null, alert: null, publishProblem: { itemId: "p1" } }, "error", { label: "Open calendar", href: "/calendar" }],
  ["a publish problem without its post", { kind: "PUBLISH_PROBLEM", count: 1, taskId: null, workflow: null, alert: null }, "error", null],
  ["channel not connected", { kind: "CHANNEL_DISCONNECTED", count: 1, taskId: null, workflow: null, alert: null }, "action", { label: "Open channels", href: "/social" }],
  ["channels not connected, grouped", { kind: "CHANNEL_DISCONNECTED", count: 2, taskId: null, workflow: null, alert: null }, "action", { label: "Open channels", href: "/social" }],
  ["a connection that stopped working", problem("CONNECTIONS", "META_ADS"), "action", { label: "Open Connections", href: "/connections?problem=META_ADS" }],
  ["a sync that fails", problem("SHOPIFY_QUOTES"), "action", { label: "See what to do", href: "/crm?tab=quotes" }],
  ["a sync of a kind it doesn't know", problem("SOMETHING" as ProblemPlace), "action", { label: "See what to do", href: "/connections" }],
  ["an account problem that is fixed", problem("PRODUCTS", "SHOPIFY", "2026-12-16T00:00:00.000Z"), "success", { label: "Open", href: "/products" }],
  ["an account problem it can't read", { ...problem("PRODUCTS"), problem: null }, "action", null],
  ["a low Google review", { kind: "REVIEW_ALERT", count: 1, taskId: null, workflow: null, alert: null, review: { reviewId: "AbC/1+=" } }, "action", { label: "Open review", href: "/reviews?review=AbC%2F1%2B%3D" }],
  ["low Google reviews, grouped", { kind: "REVIEW_ALERT", count: 2, taskId: null, workflow: null, alert: null, review: { reviewId: "r1" } }, "action", { label: "Open reviews", href: "/reviews" }],
  ["a low Google review without its id", { kind: "REVIEW_ALERT", count: 1, taskId: null, workflow: null, alert: null }, "action", { label: "Open reviews", href: "/reviews" }],
  ["review replies waiting", { kind: "REVIEW_REPLY", count: 1, taskId: null, workflow: null, alert: null }, "action", { label: "Open reviews", href: "/reviews" }],
  ["a message on a post", postNotice("message"), "action", { label: "Open post", href: "/calendar?post=p%201" }],
  ["an answer on a post", postNotice("answer"), "activity", { label: "Open post", href: "/calendar?post=p%201" }],
  ["a colleague's message to a client", postNotice("toClient"), "activity", { label: "Open post", href: "/calendar?post=p%201" }],
  ["a post notice of an event it doesn't know", postNotice("someday"), "activity", { label: "Open post", href: "/calendar?post=p%201" }],
  ["a post notice it can't read", { ...postNotice("message"), postNotice: null }, "activity", null],
  ["a workflow notice whose workflow is gone", { kind: "WORKFLOW", count: 1, taskId: null, workflow: null, alert: null }, "activity", null],
];

describe("notificationMeta", () => {
  it.each(cases)("%s", (_name, input, category, action) => {
    expect(notificationMeta(input)).toEqual({ category, action });
  });

  it("covers every stored kind and every workflow event", () => {
    const kinds = new Set(cases.map((c) => c[1].kind));
    for (const k of Object.values(NotificationKind)) expect(kinds).toContain(k);
    const events = new Set(cases.map((c) => c[1].workflow?.event));
    for (const e of WORKFLOW_NOTICE_EVENTS) expect(events).toContain(e);
  });

  it("an event it doesn't know still maps, to activity and the workflow", () => {
    expect(notificationMeta(flow("someday" as WorkflowNoticeEvent))).toEqual({ category: "activity", action: { label: "View workflow", href: wf } });
  });

  it("keeps the review gates and drafts apart from the plain finish", () => {
    expect(notificationMeta(flow("plan")).action?.label).toBe("Review plan");
    const ad = { kind: "AD_ALERT", count: 1, taskId: null, workflow: null, alert: null };
    expect([notificationMeta(ad), notificationMeta({ ...ad, adPlatform: "GOOGLE" })].map((m) => m.action?.href)).toEqual(["/ads?tab=ads", "/ads?tab=google-ads"]);
    expect(notificationMeta(flow("drafts")).action?.label).toBe("Review drafts");
    expect(notificationMeta(flow("drafts", 0)).action?.label).toBe("View workflow");
  });
});
