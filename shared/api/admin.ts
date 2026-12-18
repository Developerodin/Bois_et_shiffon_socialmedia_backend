import type { DateRange } from "../data-sources";
import type { PermissionKey } from "../permissions";

/** The platform admin console's API (GET /api/v1/admin/...). Dates are ISO strings; spend-bearing responses carry the USD to INR rate. */

/** Rows per page of every list; also the size of a log or timeline page. */
export const ADMIN_PAGE_SIZE = 50;

/** `?ws=` value for activity outside any workspace (the Activity list's "no workspace" rows). */
export const NO_WORKSPACE = "none";

/** The period switch (Spend, Activity, Logs): `?days=` 7, 30 (the default, left out of the URL), 90 or all. */
export const PERIODS = [
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "all", label: "All time" },
];
export function period(v?: string) {
  const value = PERIODS.some((p) => p.value === v) ? v! : "30";
  return { value, days: value === "all" ? null : Number(value), param: value === "30" ? undefined : value, span: value === "all" ? "all time" : `last ${value} days` };
}

/** "plan": the plan with the most credits first, workspaces without one last. */
export const WORKSPACE_SORTS = ["newest", "spend", "active", "name", "plan"] as const;
export type WorkspaceSort = (typeof WORKSPACE_SORTS)[number];
export const ACTIVITY_SORTS = ["active", "visits", "actions", "tasks", "spend"] as const;
export type ActivitySort = (typeof ACTIVITY_SORTS)[number];
export type LogKind = "audit" | "runs" | "events" | "calls" | "jobs" | "email";

/** What one role grants, and the role it comes from. */
export type MemberPermissions = { key: PermissionKey; description: string; via: string }[];

type Named = { who: string | null; workspace: string | null; brand: string | null };
/** `rows` of a list that has pages: offset pages (`next` is the next page number) or keyset pages (`next` is the cursor). */
type Paged = { total: number; pages: number; next: string | null };
type Fx = { usdInr: number | null };

export type AdminSpendTotals = {
  aiUsd: number; aiUsd30: number; apiUsd: number; apiUsd30: number;
  calls: number; calls30: number; apiCalls: number; apiCalls30: number;
  tokens: number; lastCall: string | null;
};

/** The Overview's `?from=&to=`: at most this many days (both ends counted), never past today. All days are UTC. */
export const OVERVIEW_MAX_DAYS = 366;
/** The range when neither `from` nor `to` is given: the last 30 days, today included. */
export const OVERVIEW_DEFAULT_DAYS = 30;
/** Page views are kept this long, so the active users trend goes back no further. */
export const ACTIVE_USERS_DAYS = 180;

/**
 * One figure against the period before. Totals (workspaces, users) are counted at the end of `to` and at the end of
 * the day before `from`; flows (AI calls, their cost) are summed over the range and over `previous`.
 * `changePct`: one decimal, negative when it fell; "new" when there was nothing before; 0 when both are 0;
 * null for a spend when the period before holds AI calls without a recorded cost, so there is nothing fair to compare with.
 */
export type AdminFigure = { value: number; previous: number; changePct: number | "new" | null };

/** GET /admin/overview?from=&to= (both or neither; 422 for a range it can't take). */
export type AdminOverview = Fx & {
  range: DateRange;
  /** The same number of days right before `range`. */
  previous: DateRange;
  figures: {
    /** Workspaces that exist today, by the day they were made (a deleted one leaves no row). */
    workspaces: AdminFigure;
    /** Active accounts by their current status: invited, suspended, deleted and platform admin accounts aren't counted. */
    users: AdminFigure;
    /** AI calls, test runs left out. One request can make several calls. */
    aiCalls: AdminFigure;
    /** What those calls cost us in USD (list price), not revenue. */
    aiUsd: AdminFigure;
    /** Always null: no payments are recorded. Shown as "Not available yet", never as 0. */
    revenue: null;
  };
  /** The five workspaces that cost most over the range, costliest first; ones that cost nothing follow, newest first. */
  topWorkspaces: {
    id: string;
    name: string;
    /** The active plan's id (starter, professional); null without one. */
    plan: string | null;
    members: number;
    aiCalls: number;
    /** AI calls plus other paid APIs: our cost, not revenue. */
    usd: number;
    /** The newest AI call or customer action, whenever it was; admin visits and plan changes don't count. */
    lastActive: string | null;
  }[];
  /** The newest 8 audit entries, whatever the range; the same rows as the audit log. */
  recent: AdminLogRow[];
};

/** `?metric=`: AI calls a day, people with a page view a day (admins left out), or workspaces at the end of each day. */
export const TREND_METRICS = ["ai", "active", "workspaces"] as const;
export type TrendMetric = (typeof TREND_METRICS)[number];
/** GET /admin/overview/trend?metric=&from=&to= (the same range rules; an unknown metric is "ai"). */
export type AdminTrend = {
  metric: TrendMetric;
  /** The days actually covered: `from` is later than asked when `note` is set. */
  range: DateRange;
  /** Every day of `range`, oldest first, empty days as 0. Empty when the whole range is older than page views are kept. */
  days: { day: string; value: number }[];
  /** A sentence to show with the chart (the 180-day limit of active users), or null. */
  note: string | null;
};

export type HealthStatus = "ok" | "warn" | "down" | "unknown";
export const HEALTH_KEYS = ["database", "ai", "jobs", "email", "storage", "setup"] as const;
export type HealthKey = (typeof HEALTH_KEYS)[number];
/** GET /admin/health: one row per check, in HEALTH_KEYS order. `detail` is ready to show: fixed text and numbers only. */
export type AdminHealth = { rows: { key: HealthKey; status: HealthStatus; detail: string; checkedAt: string }[] };

/** One log row: the fields every kind has, plus the kind's own (action, agent, status, cost...). */
export type AdminLogRow = Named & {
  id: string | number;
  at: string;
  workspaceId: string | null;
  brandId: string | null;
  userId: string | null;
  /**
   * Agent runs, agent log and AI calls: true when the row has a text (`error`, `message`) that isn't sent, because it can
   * quote a customer's content and no workspace is chosen; that field is then null. Read the log with `ws` set to this
   * row's workspaceId to get it, which records the opening.
   */
  textHidden?: boolean;
  [field: string]: unknown;
};
/** GET /admin/logs?log=&status=&days=&before=&ws=&who=&tests=&workspaceId= */
export type AdminLogsResponse = Paged & Fx & {
  /** `total` stopped at LOG_COUNT_MAX: there are more. */
  capped: boolean;
  kind: LogKind;
  /** The status filter as understood: null when the one asked for isn't one of `filters`. */
  status: string | null;
  filters: { value: string; label: string }[];
  rows: AdminLogRow[];
  /** The workspace picker's options; null for one workspace's logs. */
  workspaces: { id: string; name: string }[] | null;
};

/** GET /admin/spend?from=&to=&days=&tests=&workspaceId= (AdminPeriod) */
export type AdminSpend = Fx & AdminPeriod<"usd" | "calls" | "apiCalls"> & {
  aiUsd: number;
  apiUsd: number;
  calls: number;
  apiCalls: number;
  input: number;
  cached: number;
  output: number;
  /** AI calls in the period without a recorded cost (from before 2026-10-29, or by a model without a price): counted as calls, but in no sum. */
  unpriced: number;
  days: { day: string; aiUsd: number; apiUsd: number; calls: number }[];
  byWorkspace: { id: string | null; name: string; usd: number; calls: number }[];
  byBrand: { name: string; usd: number; calls: number }[];
  byModel: { model: string; usd: number; calls: number; input: number; cached: number; output: number }[];
  byTier: { tier: string; usd: number; calls: number }[];
  byTask: { task: string; usd: number; calls: number }[];
  byApi: { api: string; usd: number; calls: number }[];
};

/** GET /admin/activity?ws=&who=&days=&sort=&page= */
export type AdminActivityList = Paged & Fx & {
  page: number;
  rows: (Named & { userId: string | null; workspaceId: string | null; last: string; visits: number; actions: number; tasks: number; usd: number })[];
  workspaces: { id: string; name: string }[];
};

/** GET /admin/activity/:userId?ws=&days=&before= */
export type AdminPersonTimeline = Paged & Fx & {
  /** Null once the account is deleted. */
  user: { id: string; name: string | null; email: string } | null;
  aiUsd: number;
  apiUsd: number;
  items: (Named & {
    kind: "visit" | "action" | "task" | "ai";
    id: string;
    at: string;
    workspaceId: string | null;
    brandId: string | null;
    detail: string;
    platform?: string;
    status?: string;
    model?: string;
    usd?: number;
  })[];
  workspaces: { id: string; name: string }[];
};

/** GET /admin/people?q=&ws=&page= (`ws`: only that workspace's members; reading it records that the admin opened the workspace). */
export type AdminPeople = Paged & {
  page: number;
  /** The workspace picker's options. */
  workspaces: { id: string; name: string }[];
  rows: {
    id: string;
    email: string;
    name: string | null;
    status: string;
    isPlatformAdmin: boolean;
    createdAt: string;
    workspaces: { id: string; name: string }[];
    projectRoles: number;
    lastSignIn: string | null;
  }[];
};

/**
 * POST /admin/people/:userId/suspend, /reactivate, /password-reset (no body): what an admin can do to an account. Success is
 * AdminPersonActionResult. Refused: 409 (the account can't take it, now or ever: yourself, a platform admin, a deleted or
 * invited account, the wrong status, or mail isn't set up) or 429 (too many). `detail` is the sentence to show, and
 * `code` is "person.notPossible", "person.suspended" (a reset link for a suspended account) or "email.notConfigured".
 * `email` (reactivate only): what became of the e-mail that tells the person. The account works again in every case.
 */
export const PERSON_ACTIONS = ["suspend", "reactivate", "password-reset"] as const;
export type AdminPersonAction = (typeof PERSON_ACTIONS)[number];
export type AdminPersonActionResult = { ok: true; email?: "queued" | "not_configured" | "failed" };

/** GET /admin/people/:userId */
export type AdminPerson = {
  /** The actions this account can take from this admin now; empty for yourself, platform admins, invited and deleted accounts. */
  actions: AdminPersonAction[];
  /** Workspaces that would have no active owner left if this person were suspended (their scheduled work keeps running). 0 unless they are active. */
  soleOwnerOf: number;
  /** The account works again, but the newest e-mail to say so failed or mail isn't set up. */
  reactivationEmailUnsent?: boolean;
  user: { id: string; email: string; name: string | null; status: string; isPlatformAdmin: boolean; createdAt: string; signIn: string[] };
  lastSignIn: string | null;
  runsStarted: number;
  workspaces: {
    id: string;
    name: string;
    joinedAt: string;
    role: string | null;
    permissions: MemberPermissions;
    projects: { id: string; name: string; role: string; permissions: MemberPermissions }[];
  }[];
  /** Their latest audit entries. */
  audit: AdminLogRow[];
};

export const REQUEST_STATUSES = ["open", "resolved"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];
/**
 * GET /admin/requests?status=&page=: the problems customers reported, newest first (resolved ones by when they were
 * resolved). Reading it is recorded. POST /admin/requests/:id/resolve (no body): 409 when another admin already did, 404
 * once the request is gone; `detail` is the sentence to show.
 */
export type AdminRequests = Paged & {
  page: number;
  /** The filter as understood: anything but "resolved" is "open". */
  status: RequestStatus;
  rows: {
    id: string;
    createdAt: string;
    /** The customer's own words, with their line breaks. Plain text. */
    message: string;
    /** The path they were on; null for a suspended person. */
    page: string | null;
    person: { id: string; name: string | null; email: string; status: string };
    /** The account is suspended and can be reactivated now. */
    canReactivate: boolean;
    workspace: { id: string; name: string } | null;
    resolvedAt: string | null;
    /** The admin's e-mail. */
    resolvedBy: string | null;
  }[];
};

/** GET /admin/workspaces?q=&sort=&page= */
export type AdminWorkspaces = Paged & Fx & {
  page: number;
  /** Every customer's spend over the last 30 days, for each row's share bar. */
  customers30: number;
  rows: {
    id: string;
    name: string;
    slug: string;
    createdAt: string;
    owner: { email: string; name: string | null } | null;
    _count: { members: number; brands: number };
    spend: AdminSpendTotals;
    /** The newest AI call or customer action; admin visits and plan changes don't count. */
    lastActive: string | null;
    credits: number;
    /** The active plan's id (starter, professional); null without one. */
    plan: string | null;
    /** Credits are never charged and every plan feature works, with or without a plan (a workspace used for testing). Shown as "Unlimited". */
    unlimited: boolean;
  }[];
};

/** A plan that can be given to a workspace, and the credits it adds each period. */
export type AdminPlanOption = { id: string; credits: number };
/** A workspace's plan and what its credits did in the current 30-day period. A canceled one keeps its last period. */
export type AdminSubscription = {
  plan: string;
  status: "ACTIVE" | "CANCELED";
  periodStart: string;
  periodEnd: string;
  /** Credits the plan added for this period. */
  granted: number;
  /** Credits used since the period began, refunded charges left out. */
  spent: number;
};

/** GET /admin/plans?page= */
export type AdminPlans = Paged & {
  page: number;
  /** Every plan with the number of workspaces on it now. */
  plans: (AdminPlanOption & { workspaces: number })[];
  /** Workspaces without an active plan (never had one, or it was canceled), those with unlimited credits left out. */
  withoutPlan: number;
  /** Every workspace that has or had a plan: active ones first, soonest period end first. `credits` is the balance. */
  rows: (AdminSubscription & { workspaceId: string; workspace: string; credits: number; unlimited: boolean; /** May connect X and post there on our bill. */ xAllowed: boolean })[];
};

/**
 * POST /admin/workspaces/:workspaceId/plan: `planId` is an AdminPlanOption id, or null to cancel. Without a running
 * period (no earlier plan, or periodEnd has passed) a new one starts now, with the plan's full credits. While periodEnd is
 * ahead, canceled or not, the period keeps its dates and only what its plan credits (`granted`) lack up to the new plan's
 * is added, so the same plan again or a smaller one adds nothing. The plan it
 * already has changes nothing, even when its renewal is due. 400 for anything else as planId, 404 for no such workspace,
 * 409 (`code` "plan.busy") while someone else is changing it, 429 for too many changes (shared with the People actions);
 * `detail` is the sentence to show.
 */
export type AdminPlanRequest = { planId: string | null };
export type AdminPlanResult = {
  /** Null when the workspace never had a plan. */
  subscription: AdminSubscription | null;
  /** The credit balance after the change. */
  credits: number;
};

/**
 * PUT /admin/workspaces/:workspaceId/x: whether the workspace may connect X and post there on our bill. The same value
 * again changes nothing. 400 for anything but true or false, 404 for no such workspace, 429 as the plan's.
 */
export type AdminXRequest = { allowed: boolean };
export type AdminXResult = { allowed: boolean };

/** GET /admin/workspaces/:workspaceId */
export type AdminWorkspaceDetail = {
  workspace: { id: string; name: string; slug: string; createdAt: string; owner: { email: string; name: string | null } | null };
  /** The credit balance. */
  credits: number;
  /** Null when the workspace never had a plan. */
  subscription: AdminSubscription | null;
  /** The plans it can be given. */
  plans: AdminPlanOption[];
  /** As on the Workspaces list. */
  unlimited: boolean;
  /** May connect X and post there on our bill. */
  xAllowed: boolean;
  /** What its X posts cost this month (UTC, "2026-12"), in US dollars, and the most they may cost. */
  xSpend: { used: number; limit: number; month: string };
  spend30: number;
  calls30: number;
  members: {
    user: { id: string; email: string; name: string | null; status: string; createdAt: string };
    joinedAt: string;
    role: { name: string; slug: string } | null;
    workspacePermissions: MemberPermissions;
    projects: { brandId: string; brand: string; projectRole: string | null; effective: MemberPermissions }[];
  }[];
  brands: { id: string; name: string; status: string; createdAt: string; members: { userId: string; email: string; name: string | null; role: string }[] }[];
  roles: { name: string; slug: string; scope: "WORKSPACE" | "PROJECT"; isSystem: boolean; description: string | null; permissions: string[]; holders: number }[];
  invitations: { email: string; role: string; project: string | null; expiresAt: string }[];
};

/** GET /admin/workspaces/:workspaceId/header: what the workspace pages' shared header and tabs show. */
export type AdminWorkspaceHeader = {
  name: string;
  createdAt: string;
  owner: { email: string } | null;
  _count: { members: number; brands: number; roles: number };
};

// ── Usage & Spend ───────────────────────────────────────────────────────────

/**
 * The period of /admin/spend and /admin/credits: `from` and `to` (both or neither, the Overview's rules, 422 otherwise),
 * else `days` as in PERIODS, whose days are whole UTC days with today included.
 */
export type AdminPeriod<Figure extends string> = {
  /** Null for all time. */
  range: DateRange | null;
  /** Against the same number of days right before; null for all time. */
  change: Record<Figure, AdminFigure> | null;
};

/**
 * GET /admin/credits?from=&to=&days=&workspaceId=: the credit ledger over a period. Reading it for one workspace records
 * the opening. A charge given back (a refund) is left out of every "used" and "uses", whenever the refund came.
 */
export type AdminCredits = AdminPeriod<"added" | "used"> & {
  /** Credits that plans, starter grants and top-ups put in. */
  added: number;
  used: number;
  /** Charges made. A workspace with unlimited credits is charged 0, so it has uses but nothing used. */
  uses: number;
  /** Credits used on each day, oldest first, empty days as 0. */
  days: { day: string; value: number }[];
  /** The 100 that used most. `balance` is today's. Empty when one workspace is asked for. */
  byWorkspace: { id: string; name: string; added: number; used: number; uses: number; balance: number; unlimited: boolean }[];
  /** What credits were used on, most first: the ledger's reason ("site-audit", "agent-run:planner"). */
  byReason: { reason: string; used: number; uses: number }[];
  /** Where credits came from, most first ("plan-credits", "initial-grant"). */
  bySource: { reason: string; added: number }[];
};

// ── Logs ────────────────────────────────────────────────────────────────────

/** The audit log's rows are counted up to here; past it, `capped` is true. */
export const LOG_COUNT_MAX = 1000;
/** Days the daily clean-up keeps these logs' rows; the others are kept for good, and so are jobs that gave up. */
export const LOG_KEPT_DAYS = { events: 90, jobs: 30, email: 30 } as const;

/**
 * `log=jobs` rows add `job` (its type), `status` (PENDING, RUNNING, COMPLETED, DEAD_LETTER), `due`, `changed`, `tries`,
 * `maxTries` and `error`, with `textHidden` as for agent runs. `log=email` rows add `to` (null once a digest is sent),
 * `about` (EmailAbout), `status` (PENDING, SENT, FAILED, NOT_CONFIGURED), `tries`, `sentAt` and `error`; `who` matches
 * the address. Errors are cut short, without keys or what follows a web address. Never a payload, subject or body.
 */
export type EmailAbout = "digest" | "code" | "invitation" | "password-reset" | "other";
