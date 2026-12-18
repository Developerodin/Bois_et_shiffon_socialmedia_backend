import { Prisma, type EmailStatus, type JobStatus } from "@prisma/client";
import { ADMIN_PAGE_SIZE, LOG_COUNT_MAX, type DateRange, type EmailAbout, type LogKind, type MemberPermissions, type WorkspaceSort } from "@/shared";
import { LEGACY_ROLE_SLUG, PERMISSIONS, rolePermissions, type PermissionKey } from "@/server/auth/permissions.catalog";
import { addDays, dayDate, dayOf, utcToday } from "@/server/data/sources";
import { prisma } from "@/server/db/prisma";
import { REACTIVATED_REF } from "@/server/email/outbox";
import { hasUnlimitedCredits, unlimitedWorkspaceIds } from "@/server/services/credits";
import { planOptions, planUse } from "@/server/services/subscriptions";
import { xSpendThisMonth } from "@/server/services/x-spend";

/**
 * The platform admin console (/admin): every workspace and person, their roles and permissions, spend, usage and
 * logs. Read-only, except the audit records that an admin opened a workspace, a person or the Requests page (record*View).
 * Spend is the ledger's stored cost (AiWorkflowRun, ApiCall). Calls from before 2026-10-29 that have no stored
 * cost aren't in any sum here (npm run usage prices them from tokens); Usage & Spend says how many there were.
 * Test-set calls are logged under workspace "eval"; they're left out of customer figures unless asked for.
 * Lists filter, sort and page in SQL (People, Workspaces); logs page by keyset (`?before=`), so a deep page costs
 * what the first does. The Overview's figures are in platform-overview.ts.
 */
const DAY = 86_400_000;
export const PAGE = ADMIN_PAGE_SIZE;
export type { LogKind, MemberPermissions, WorkspaceSort };
/** `?page=` as a page number: anything odd is page 1. ponytail: capped at 1000 (deep pages read more rows, see activity.ts). */
export const pageNumber = (v?: string) => {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, 1000) : 1;
};
export const pageCount = (total: number) => Math.ceil(total / PAGE);
export const TEST_WORKSPACE = "eval";

/** A keyset cursor (`?before=`): the last row shown, "<ms>~<id>", plus "~<kind>" on a merged timeline. */
export type Cursor = { at: Date; id: string; kind?: string };
export const cursorOf = (r: { at: Date; id: string | number; kind?: string }) => [+r.at, r.id, r.kind].filter((x) => x !== undefined).join("~");
export function parseCursor(v?: string): Cursor | undefined {
  const [ms, id, kind] = (v ?? "").split("~");
  const at = new Date(Number(ms));
  // Past the year 9999 the database refuses the date.
  return ms && id && /^[\w-]{1,64}$/.test(id) && +at >= 0 && at.getTime() < 253_402_300_800_000 ? { at, id, kind } : undefined;
}
/** Rows after the cursor in (createdAt desc, id desc) order. */
export const olderThan = (c?: Cursor) => (c ? { OR: [{ createdAt: { lt: c.at } }, { createdAt: c.at, id: { lt: c.id } }] } : {});
const num = (d: Prisma.Decimal | number | null | undefined) => Number(d ?? 0);
const since = (days: number | null) => (days ? new Date(Date.now() - days * DAY) : undefined);

// ── Workspaces ──────────────────────────────────────────────────────────────

type Spend = { aiUsd: number; aiUsd30: number; apiUsd: number; apiUsd30: number; calls: number; calls30: number; apiCalls: number; apiCalls30: number; tokens: number; lastCall: Date | null };
const blankSpend = (): Spend => ({ aiUsd: 0, aiUsd30: 0, apiUsd: 0, apiUsd30: 0, calls: 0, calls30: 0, apiCalls: 0, apiCalls30: 0, tokens: 0, lastCall: null });

/** Spend and usage of these workspaces, keyed by id, all time and the last 30 days. */
async function spendByWorkspace(ids: string[]) {
  const d30 = since(30);
  const only = { workspaceId: { in: ids } };
  const ai = (where: Prisma.AiWorkflowRunWhereInput) =>
    prisma.aiWorkflowRun.groupBy({ by: ["workspaceId"], where: { ...only, ...where }, _sum: { costUsd: true, inputTokens: true, outputTokens: true }, _count: { _all: true }, _max: { createdAt: true } });
  const api = (where: Prisma.ApiCallWhereInput) => prisma.apiCall.groupBy({ by: ["workspaceId"], where: { ...only, ...where }, _sum: { costUsd: true }, _count: { _all: true } });
  const [aiAll, ai30, apiAll, api30] = await Promise.all([ai({}), ai({ createdAt: { gte: d30 } }), api({}), api({ createdAt: { gte: d30 } })]);
  const out = new Map<string, Spend>();
  const get = (id: string | null) => out.get(id ?? "") ?? out.set(id ?? "", blankSpend()).get(id ?? "")!;
  for (const r of aiAll) Object.assign(get(r.workspaceId), { aiUsd: num(r._sum.costUsd), calls: r._count._all, tokens: (r._sum.inputTokens ?? 0) + (r._sum.outputTokens ?? 0), lastCall: r._max.createdAt });
  for (const r of ai30) Object.assign(get(r.workspaceId), { aiUsd30: num(r._sum.costUsd), calls30: r._count._all });
  for (const r of apiAll) Object.assign(get(r.workspaceId), { apiUsd: num(r._sum.costUsd), apiCalls: r._count._all });
  for (const r of api30) Object.assign(get(r.workspaceId), { apiUsd30: num(r._sum.costUsd), apiCalls30: r._count._all });
  return out;
}

/** What admins did to a workspace (opening it, setting its plan) isn't the customer being active. For AuditEvent `e`. */
const CUSTOMER_ACTION = Prisma.sql`e.action NOT LIKE 'platform.%' AND e.action <> 'plan.set'`;

/**
 * The newest AI call and the newest customer action of each workspace. One index row per workspace for the call; for
 * the action, the rows from the newest back to the first that isn't an admin's.
 */
export async function lastSeen(ids: string[]) {
  const rows = await prisma.$queryRaw<{ id: string; call: Date | null; active: Date | null }[]>`
    SELECT id, call, GREATEST(call, action) AS active FROM (
      SELECT w.id, (SELECT MAX(a."createdAt") FROM "AiWorkflowRun" a WHERE a."workspaceId" = w.id) AS call,
        (SELECT MAX(e."createdAt") FROM "AuditEvent" e WHERE e."workspaceId" = w.id AND ${CUSTOMER_ACTION}) AS action
      FROM unnest(${ids}::text[]) AS w(id)) x`;
  return new Map(rows.map((r) => [r.id, r]));
}

/**
 * One page of workspaces, searched (name or owner email), sorted and paged in SQL; spend and last activity are
 * worked out for that page only. Spend is the last 30 days, AI calls plus other paid APIs; last activity is lastSeen's.
 */
export async function listWorkspaces({ q = "", sort = "newest", page = 1 }: { q?: string; sort?: WorkspaceSort; page?: number }) {
  const d30 = since(30)!;
  const like = `%${q.trim().replace(/[\\%_]/g, "\\$&")}%`;
  const match = q.trim() ? Prisma.sql`WHERE w.name ILIKE ${like} OR o.email ILIKE ${like}` : Prisma.empty;
  const order = {
    newest: Prisma.sql`w."createdAt" DESC`,
    name: Prisma.sql`w.name ASC`,
    spend: Prisma.sql`COALESCE((SELECT SUM(a."costUsd") FROM "AiWorkflowRun" a WHERE a."workspaceId" = w.id AND a."createdAt" >= ${d30}), 0)
      + COALESCE((SELECT SUM(c."costUsd") FROM "ApiCall" c WHERE c."workspaceId" = w.id AND c."createdAt" >= ${d30}), 0) DESC`,
    active: Prisma.sql`GREATEST((SELECT MAX(a."createdAt") FROM "AiWorkflowRun" a WHERE a."workspaceId" = w.id),
      (SELECT MAX(e."createdAt") FROM "AuditEvent" e WHERE e."workspaceId" = w.id AND ${CUSTOMER_ACTION})) DESC NULLS LAST`,
    plan: Prisma.sql`array_position(${planOptions().sort((a, b) => b.credits - a.credits).map((p) => p.id)}::text[],
      (SELECT s."planId" FROM "Subscription" s WHERE s."workspaceId" = w.id AND s.status = 'ACTIVE')) NULLS LAST, w."createdAt" DESC`,
  }[sort];
  const [found, [{ total }], [{ usd }]] = await Promise.all([
    prisma.$queryRaw<{ id: string }[]>`SELECT w.id FROM "Workspace" w LEFT JOIN "User" o ON o.id = w."ownerUserId" ${match}
      ORDER BY ${order}, w.id LIMIT ${PAGE} OFFSET ${(page - 1) * PAGE}`,
    prisma.$queryRaw<{ total: bigint }[]>`SELECT COUNT(*) AS total FROM "Workspace" w LEFT JOIN "User" o ON o.id = w."ownerUserId" ${match}`,
    // Every customer's 30-day spend (for each row's share bar): existing workspaces only, so test runs are left out.
    prisma.$queryRaw<{ usd: Prisma.Decimal | null }[]>`SELECT
      COALESCE((SELECT SUM("costUsd") FROM "AiWorkflowRun" WHERE "createdAt" >= ${d30} AND "workspaceId" IN (SELECT id FROM "Workspace")), 0)
      + COALESCE((SELECT SUM("costUsd") FROM "ApiCall" WHERE "createdAt" >= ${d30} AND "workspaceId" IN (SELECT id FROM "Workspace")), 0) AS usd`,
  ]);
  const ids = found.map((r) => r.id);
  const [workspaces, spend, credits, seen] = await Promise.all([
    prisma.workspace.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, slug: true, createdAt: true, owner: { select: { email: true, name: true } }, subscription: { select: { planId: true, status: true } }, _count: { select: { members: true, brands: true } } },
    }),
    spendByWorkspace(ids),
    prisma.creditEntry.groupBy({ by: ["workspaceId"], where: { workspaceId: { in: ids } }, _sum: { delta: true } }),
    lastSeen(ids),
  ]);
  const byId = new Map(workspaces.map((w) => [w.id, w]));
  const rows = ids.flatMap((id) => {
    const w = byId.get(id);
    if (!w) return []; // deleted between the two reads
    return [{ ...w, plan: w.subscription?.status === "ACTIVE" ? w.subscription.planId : null, unlimited: hasUnlimitedCredits(id), spend: spend.get(id) ?? blankSpend(), lastActive: seen.get(id)?.active ?? null, credits: credits.find((c) => c.workspaceId === id)?._sum.delta ?? 0 }];
  });
  return { total: Number(total), customers30: num(usd), rows, hasMore: Number(total) > page * PAGE };
}

const DESCRIPTION = new Map<string, string>(PERMISSIONS.map(([key, , description]) => [key, description]));
const perms = (keys: string[], via: string): MemberPermissions => keys.map((key) => ({ key: key as PermissionKey, description: DESCRIPTION.get(key) ?? key, via }));

/**
 * One workspace's people, projects and roles. Roles are resolved as server/auth/permissions.ts does (the member's
 * role, or for older rows the built-in role their legacy enum maps to); on a project, workspace role ∪ that
 * project's role. scripts/check-platform-admin.ts compares this with effectivePermissions() for every member and
 * project.
 */
export async function workspaceDetail(workspaceId: string) {
  const [ws, credits, plans, spend30, calls30, xSpend] = await Promise.all([
    prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: {
        id: true, name: true, slug: true, createdAt: true, xAllowed: true,
        owner: { select: { email: true, name: true } },
        roles: { orderBy: [{ scope: "asc" }, { isSystem: "desc" }, { name: "asc" }] },
        members: { orderBy: { createdAt: "asc" }, include: { user: { select: { id: true, email: true, name: true, status: true, createdAt: true } }, roleRef: true } },
        brands: {
          orderBy: { createdAt: "asc" },
          select: { id: true, displayName: true, status: true, createdAt: true, members: { include: { user: { select: { id: true, email: true, name: true } }, role: true } } },
        },
        invitations: { where: { acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } }, orderBy: { createdAt: "desc" }, include: { role: { select: { name: true } }, brand: { select: { displayName: true } } } },
      },
    }),
    prisma.creditEntry.aggregate({ where: { workspaceId }, _sum: { delta: true } }),
    planUse([workspaceId]),
    Promise.all([
      prisma.aiWorkflowRun.aggregate({ where: { workspaceId, createdAt: { gte: since(30) } }, _sum: { costUsd: true } }),
      prisma.apiCall.aggregate({ where: { workspaceId, createdAt: { gte: since(30) } }, _sum: { costUsd: true } }),
    ]),
    prisma.aiWorkflowRun.count({ where: { workspaceId, createdAt: { gte: since(30) } } }),
    xSpendThisMonth(workspaceId),
  ]);
  if (!ws) return null;

  const roleOf = (m: (typeof ws.members)[number]) => m.roleRef ?? ws.roles.find((r) => r.slug === LEGACY_ROLE_SLUG[m.role]) ?? null;
  const members = ws.members.map((m) => {
    const role = roleOf(m);
    return {
      user: m.user,
      joinedAt: m.createdAt,
      role: role ? { name: role.name, slug: role.slug } : null,
      workspacePermissions: perms(role ? rolePermissions(role) : [], role?.name ?? "–"),
      // Per project: what they can do there, and which role each permission comes from.
      projects: ws.brands.map((b) => {
        const grant = b.members.find((bm) => bm.userId === m.userId);
        const fromWs = new Set(role ? rolePermissions(role) : []);
        const extra = (grant ? rolePermissions(grant.role) : []).filter((p) => !fromWs.has(p));
        return { brandId: b.id, brand: b.displayName, projectRole: grant?.role.name ?? null, effective: [...perms([...fromWs], role?.name ?? "–"), ...perms(extra, grant?.role.name ?? "–")] };
      }),
    };
  });

  return {
    workspace: { id: ws.id, name: ws.name, slug: ws.slug, createdAt: ws.createdAt, owner: ws.owner },
    credits: credits._sum.delta ?? 0,
    subscription: plans.get(workspaceId) ?? null,
    plans: planOptions(),
    unlimited: hasUnlimitedCredits(workspaceId),
    xAllowed: ws.xAllowed,
    xSpend,
    spend30: num(spend30[0]._sum.costUsd) + num(spend30[1]._sum.costUsd),
    calls30,
    members,
    brands: ws.brands.map((b) => ({ id: b.id, name: b.displayName, status: b.status, createdAt: b.createdAt, members: b.members.map((m) => ({ userId: m.userId, email: m.user.email, name: m.user.name, role: m.role.name })) })),
    roles: ws.roles.map((r) => ({ name: r.name, slug: r.slug, scope: r.scope, isSystem: r.isSystem, description: r.description, permissions: rolePermissions(r), holders: ws.members.filter((m) => roleOf(m)?.id === r.id).length + ws.brands.reduce((n, b) => n + b.members.filter((bm) => bm.roleId === r.id).length, 0) })),
    invitations: ws.invitations.map((i) => ({ email: i.email, role: i.role.name, project: i.brand?.displayName ?? null, expiresAt: i.expiresAt })),
  };
}
export type WorkspaceDetail = NonNullable<Awaited<ReturnType<typeof workspaceDetail>>>;

/** One page of the workspaces that have or had a plan (active first, soonest period end first), and how many are on each. */
export async function listPlans(page: number) {
  const [total, withoutPlan, counts, subs] = await Promise.all([
    prisma.subscription.count(),
    prisma.workspace.count({ where: { id: { notIn: unlimitedWorkspaceIds() }, subscription: { isNot: { status: "ACTIVE" } } } }),
    prisma.subscription.groupBy({ by: ["planId"], where: { status: "ACTIVE" }, _count: { _all: true } }),
    prisma.subscription.findMany({ orderBy: [{ status: "asc" }, { periodEnd: "asc" }, { id: "asc" }], skip: (page - 1) * PAGE, take: PAGE, select: { workspaceId: true, workspace: { select: { name: true, xAllowed: true } } } }),
  ]);
  const ids = subs.map((s) => s.workspaceId);
  const [use, balances] = await Promise.all([planUse(ids), prisma.creditEntry.groupBy({ by: ["workspaceId"], where: { workspaceId: { in: ids } }, _sum: { delta: true } })]);
  return {
    total,
    hasMore: total > page * PAGE,
    plans: planOptions().map((p) => ({ ...p, workspaces: counts.find((c) => c.planId === p.id)?._count._all ?? 0 })),
    withoutPlan,
    rows: subs.flatMap((s) => {
      const u = use.get(s.workspaceId);
      return u ? [{ workspaceId: s.workspaceId, workspace: s.workspace.name, credits: balances.find((b) => b.workspaceId === s.workspaceId)?._sum.delta ?? 0, unlimited: hasUnlimitedCredits(s.workspaceId), xAllowed: s.workspace.xAllowed, ...u }] : []; // gone between the two reads
    }),
  };
}

// ── People ──────────────────────────────────────────────────────────────────

export async function listPeople({ q = "", workspaceId, page = 1 }: { q?: string; workspaceId?: string; page?: number }) {
  const needle = q.trim();
  const where: Prisma.UserWhereInput = { deletedAt: null, ...(workspaceId ? { memberships: { some: { workspaceId } } } : {}), ...(needle ? { OR: [{ email: { contains: needle, mode: "insensitive" } }, { name: { contains: needle, mode: "insensitive" } }] } : {}) };
  const [total, users] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * PAGE,
      take: PAGE,
      select: { id: true, email: true, name: true, status: true, isPlatformAdmin: true, createdAt: true, memberships: { select: { workspace: { select: { id: true, name: true } } } }, _count: { select: { brandMembers: true } } },
    }),
  ]);
  const signIns = await prisma.auditEvent.groupBy({ by: ["actorUserId"], where: { action: "auth.login", actorUserId: { in: users.map((u) => u.id) } }, _max: { createdAt: true } });
  return {
    total,
    hasMore: total > page * PAGE,
    rows: users.map((u) => ({ ...u, workspaces: u.memberships.map((m) => m.workspace), projectRoles: u._count.brandMembers, lastSignIn: signIns.find((s) => s.actorUserId === u.id)?._max.createdAt ?? null })),
  };
}

/** One person across the platform: every workspace and project they're in, with their role and what it allows. */
export async function personDetail(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true, email: true, name: true, status: true, isPlatformAdmin: true, createdAt: true,
      accounts: { select: { provider: true } },
      memberships: { orderBy: { createdAt: "asc" }, include: { roleRef: true, workspace: { select: { id: true, name: true, roles: true } } } },
      brandMembers: { include: { role: true, brand: { select: { id: true, displayName: true, workspaceId: true } } } },
    },
  });
  if (!user) return null;
  const [lastSignIn, reactivationEmail, runs] = await Promise.all([
    prisma.auditEvent.findFirst({ where: { actorUserId: userId, action: "auth.login" }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }),
    // `to` is there for its index.
    user.status === "ACTIVE" ? prisma.emailOutbox.findFirst({ where: { to: user.email, ref: `${REACTIVATED_REF}${userId}` }, orderBy: { createdAt: "desc" }, select: { status: true } }) : null,
    prisma.agentRun.count({ where: { triggeredByUserId: userId } }),
  ]);
  const workspaces = user.memberships.map((m) => {
    const role = m.roleRef ?? m.workspace.roles.find((r) => r.slug === LEGACY_ROLE_SLUG[m.role]) ?? null;
    return {
      id: m.workspace.id,
      name: m.workspace.name,
      joinedAt: m.createdAt,
      role: role?.name ?? null,
      permissions: perms(role ? rolePermissions(role) : [], role?.name ?? "–"),
      projects: user.brandMembers.filter((b) => b.brand.workspaceId === m.workspace.id).map((b) => ({ id: b.brand.id, name: b.brand.displayName, role: b.role.name, permissions: perms(rolePermissions(b.role), b.role.name) })),
    };
  });
  return {
    user: { id: user.id, email: user.email, name: user.name, status: user.status, isPlatformAdmin: user.isPlatformAdmin, createdAt: user.createdAt, signIn: [...new Set(["password", ...user.accounts.map((a) => a.provider)])] },
    lastSignIn: lastSignIn?.createdAt ?? null,
    reactivationEmailUnsent: reactivationEmail?.status === "FAILED" || reactivationEmail?.status === "NOT_CONFIGURED",
    runsStarted: runs,
    workspaces,
  };
}
export type PersonDetail = NonNullable<Awaited<ReturnType<typeof personDetail>>>;

// ── Spend ───────────────────────────────────────────────────────────────────

/** `range`: UTC days, both ends counted; null is all time. */
export type SpendScope = { range: DateRange | null; workspaceId?: string; includeTests?: boolean };

/** The range as instants: from the start of its first day to the end of its last. */
const bounds = ({ from, to }: DateRange) => ({ gte: dayDate(from), lt: dayDate(addDays(to, 1)) });
/** `AND "createdAt"` within the range, for raw SQL; nothing for all time. */
export const createdWithin = (range: DateRange | null) => (range ? Prisma.sql`AND "createdAt" >= ${bounds(range).gte} AND "createdAt" < ${bounds(range).lt}` : Prisma.empty);
/** Every day of a range, oldest first; for all time, from the first day that has a row until today. */
export function daysOf(range: DateRange | null, rows: { day: Date }[]) {
  const { from, to } = range ?? { from: rows.map((r) => dayOf(r.day)).sort()[0] ?? utcToday(), to: utcToday() };
  const days: string[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) days.push(day);
  return days;
}

/** AI calls that cost something nobody recorded, so no sum holds them: from before costs were stored (2026-10-29), or by a model without a price. */
const NO_COST = { costUsd: null, model: { not: "mock" }, status: { not: "FAILED" } } satisfies Prisma.AiWorkflowRunWhereInput;
/** Those from before costs were stored. Bounded by that day, so only those are read. */
export const UNPRICED = { ...NO_COST, createdAt: { lt: dayDate("2026-10-30") } } satisfies Prisma.AiWorkflowRunWhereInput;

/** The ledger rows a scope covers: a period, one workspace or all, with or without the test set. */
function scopeWhere({ range, workspaceId, includeTests }: SpendScope) {
  const period = range ? { createdAt: bounds(range) } : {};
  return {
    ai: { ...period, ...(workspaceId ? { workspaceId } : includeTests ? {} : { NOT: { workspaceId: TEST_WORKSPACE } }) } satisfies Prisma.AiWorkflowRunWhereInput,
    api: { ...period, ...(workspaceId ? { workspaceId } : includeTests ? {} : { OR: [{ workspaceId: null }, { NOT: { workspaceId: TEST_WORKSPACE } }] }) } satisfies Prisma.ApiCallWhereInput,
    sql: Prisma.sql`${createdWithin(range)} ${workspaceId ? Prisma.sql`AND "workspaceId" = ${workspaceId}` : includeTests ? Prisma.empty : Prisma.sql`AND "workspaceId" IS DISTINCT FROM ${TEST_WORKSPACE}`}`,
  };
}

/** How many of a scope's AI calls have no recorded cost. A spend that leaves some out is nothing to compare with (`figure`). */
export const callsWithoutCost = (scope: SpendScope) => prisma.aiWorkflowRun.count({ where: { AND: [scopeWhere(scope).ai, NO_COST] } });

/** A scope's totals only, to compare a period with the one before it. */
export async function spendTotals(scope: SpendScope) {
  const w = scopeWhere(scope);
  const [ai, api, unpriced] = await Promise.all([
    prisma.aiWorkflowRun.aggregate({ where: w.ai, _sum: { costUsd: true }, _count: { _all: true } }),
    prisma.apiCall.aggregate({ where: w.api, _sum: { costUsd: true }, _count: { _all: true } }),
    callsWithoutCost(scope),
  ]);
  return { usd: num(ai._sum.costUsd) + num(api._sum.costUsd), calls: ai._count._all, apiCalls: api._count._all, unpriced };
}

/** Spend and usage for a scope, broken down every way the console shows it, with one total per day. */
export async function spendBreakdown(scope: SpendScope) {
  const w = scopeWhere(scope);
  const [aiTotal, apiTotal, byWorkspace, byBrand, byModel, byTier, byTask, byApi, aiDays, apiDays, unpriced] = await Promise.all([
    prisma.aiWorkflowRun.aggregate({ where: w.ai, _sum: { costUsd: true, inputTokens: true, cachedInputTokens: true, outputTokens: true }, _count: { _all: true } }),
    prisma.apiCall.aggregate({ where: w.api, _sum: { costUsd: true }, _count: { _all: true } }),
    scope.workspaceId ? Promise.resolve([]) : prisma.aiWorkflowRun.groupBy({ by: ["workspaceId"], where: w.ai, _sum: { costUsd: true }, _count: { _all: true } }),
    scope.workspaceId ? prisma.aiWorkflowRun.groupBy({ by: ["brandId"], where: w.ai, _sum: { costUsd: true }, _count: { _all: true } }) : Promise.resolve([]),
    prisma.aiWorkflowRun.groupBy({ by: ["model"], where: w.ai, _sum: { costUsd: true, inputTokens: true, cachedInputTokens: true, outputTokens: true }, _count: { _all: true } }),
    prisma.aiWorkflowRun.groupBy({ by: ["tier"], where: w.ai, _sum: { costUsd: true }, _count: { _all: true } }),
    prisma.aiWorkflowRun.groupBy({ by: ["workflowId"], where: w.ai, _sum: { costUsd: true }, _count: { _all: true }, orderBy: { _sum: { costUsd: "desc" } }, take: 25 }),
    prisma.apiCall.groupBy({ by: ["provider", "operation"], where: w.api, _sum: { costUsd: true }, _count: { _all: true } }),
    prisma.$queryRaw<{ day: Date; usd: Prisma.Decimal | null; calls: bigint }[]>`SELECT date_trunc('day', "createdAt") AS day, SUM("costUsd") AS usd, COUNT(*) AS calls FROM "AiWorkflowRun" WHERE TRUE ${w.sql} GROUP BY 1`,
    prisma.$queryRaw<{ day: Date; usd: Prisma.Decimal | null; calls: bigint }[]>`SELECT date_trunc('day', "createdAt") AS day, SUM("costUsd") AS usd, COUNT(*) AS calls FROM "ApiCall" WHERE TRUE ${w.sql} GROUP BY 1`,
    callsWithoutCost(scope),
  ]);
  // Names for the ids.
  const [workspaces, brands] = await Promise.all([
    prisma.workspace.findMany({ where: { id: { in: byWorkspace.map((r) => r.workspaceId).filter((x): x is string => !!x) } }, select: { id: true, name: true } }),
    prisma.brand.findMany({ where: { id: { in: byBrand.map((r) => r.brandId).filter((x): x is string => !!x) } }, select: { id: true, displayName: true } }),
  ]);
  // One row per day of the period (empty days included, so the chart's gaps are real), oldest first.
  const days = daysOf(scope.range, [...aiDays, ...apiDays]).map((day) => ({ day, aiUsd: 0, apiUsd: 0, calls: 0 }));
  const at = new Map(days.map((d) => [d.day, d]));
  for (const r of aiDays) Object.assign(at.get(dayOf(r.day)) ?? {}, { aiUsd: num(r.usd), calls: Number(r.calls) });
  for (const r of apiDays) Object.assign(at.get(dayOf(r.day)) ?? {}, { apiUsd: num(r.usd) });

  const wsName = new Map(workspaces.map((x) => [x.id, x.name]));
  const brandName = new Map(brands.map((x) => [x.id, x.displayName]));
  const sortUsd = <T extends { usd: number }>(rows: T[]) => rows.sort((a, b) => b.usd - a.usd);
  return {
    aiUsd: num(aiTotal._sum.costUsd),
    apiUsd: num(apiTotal._sum.costUsd),
    calls: aiTotal._count._all,
    apiCalls: apiTotal._count._all,
    input: aiTotal._sum.inputTokens ?? 0,
    cached: aiTotal._sum.cachedInputTokens ?? 0,
    output: aiTotal._sum.outputTokens ?? 0,
    unpriced,
    days,
    byWorkspace: sortUsd(byWorkspace.map((r) => ({ id: r.workspaceId, name: r.workspaceId === TEST_WORKSPACE ? "Test runs" : r.workspaceId ? (wsName.get(r.workspaceId) ?? "Deleted workspace") : "No workspace", usd: num(r._sum.costUsd), calls: r._count._all }))),
    byBrand: sortUsd(byBrand.map((r) => ({ name: (r.brandId && brandName.get(r.brandId)) ?? "Deleted project or none", usd: num(r._sum.costUsd), calls: r._count._all }))),
    byModel: sortUsd(byModel.map((r) => ({ model: r.model, usd: num(r._sum.costUsd), calls: r._count._all, input: r._sum.inputTokens ?? 0, cached: r._sum.cachedInputTokens ?? 0, output: r._sum.outputTokens ?? 0 }))),
    byTier: sortUsd(byTier.map((r) => ({ tier: r.tier ?? "before tiers", usd: num(r._sum.costUsd), calls: r._count._all }))),
    byTask: byTask.map((r) => ({ task: r.workflowId, usd: num(r._sum.costUsd), calls: r._count._all })),
    byApi: sortUsd(byApi.map((r) => ({ api: `${r.provider} ${r.operation}`, usd: num(r._sum.costUsd), calls: r._count._all }))),
  };
}

// ── Logs ────────────────────────────────────────────────────────────────────

/** What each log can be narrowed to (the `status` filter). */
export const LOG_FILTERS: Record<LogKind, { value: string; label: string }[]> = {
  audit: [{ value: "auth", label: "Sign-ins" }, { value: "platform", label: "Platform admin" }, { value: "content", label: "Content" }, { value: "member", label: "Members & roles" }],
  runs: [{ value: "FAILED", label: "Failed" }, { value: "SUCCEEDED", label: "Succeeded" }, { value: "RUNNING", label: "Running" }, { value: "QUEUED", label: "Queued" }],
  events: [{ value: "ERROR", label: "Errors" }, { value: "WARN", label: "Warnings" }, { value: "SUCCESS", label: "Successes" }, { value: "INFO", label: "Info" }],
  calls: [{ value: "FAILED", label: "Failed" }, { value: "ESCALATED", label: "Asked again" }, { value: "FELL_BACK", label: "Used a backup" }, { value: "flagged", label: "Checks flagged" }],
  jobs: [{ value: "DEAD_LETTER", label: "Gave up" }, { value: "PENDING", label: "Waiting" }, { value: "RUNNING", label: "Running" }, { value: "COMPLETED", label: "Done" }],
  email: [{ value: "FAILED", label: "Failed" }, { value: "PENDING", label: "Waiting" }, { value: "SENT", label: "Sent" }, { value: "NOT_CONFIGURED", label: "Mail not set up" }],
};

/**
 * What safeError hides, in order. It would rather hide too much: a secret in a shape not listed here still goes when it
 * is long, and any six digits in a row go, as a mail server's refusal can quote a subject that holds a sign-in code.
 * ponytail: a pattern list, so a short secret without a name before it (a password in a sentence) gets through. The
 * real fix for one that does is at the caller that stores it.
 */
const SECRETS: [RegExp, string][] = [
  // Addresses: all of one with a login in it, else everything after the host (tokens ride in paths and queries).
  [/([a-z][a-z0-9+.-]*:\/\/)\S*@\S*/gi, "$1…"],
  [/([a-z][a-z0-9+.-]*:\/\/[^\s/?#"'<>:…]+)[^\s"'<>]*/gi, "$1/…"],
  // Paths without a host: invitation and reset links, and any query.
  [/(\/(?:invite|reset)[\w-]*\/)[^\s"'<>]+/gi, "$1…"],
  [/(\/[^\s?"'<>]*\?)[^\s"'<>]+/g, "$1…"],
  // Named values: `Authorization: Basic …`, `refresh_token=…`, `"hf_secret":"…"` (also inside quoted JSON), `apiKey: …`.
  [/(authorization\\?["']?\s*[=:]\s*)(?:(?:bearer|basic|token|digest)\s+)?\S+/gi, "$1…"],
  [/\b(bearer|basic)\s+\S+/gi, "$1 …"],
  [/((?:token|key|secret|password)\\?["']?\s*[=:]\s*)(?:\\?"[^"]*"?|'[^']*'?|[^\s"'&,;]+)/gi, "$1…"],
  // "access token EAAG…": the next word, when it looks like a key and not like English.
  [/\b((?:[Tt]oken|[Kk]ey|[Ss]ecret|[Pp]assword)\s+)(?=\S*(?:\d|[a-z][A-Z]|[A-Z]{2}))\S{8,}/g, "$1…"],
  // Keys known by how they start, then anything long enough to be one (job and run ids are 25).
  [/(?<![A-Za-z0-9])(?:sk[-_]|EAA|IGA|shp[a-z]{2}_|AIza|GOCSPX-|ya29\.|eyJ|AKIA)[\w.-]{6,}/g, "…"],
  [/[A-Za-z0-9]{32,}|(?=[\w+/=-]*\d)[\w+/=-]{32,}/g, "…"],
  [/\d{6,}/g, "…"],
];

/**
 * A stored error as the Jobs and E-mail logs show it: without secrets, and cut short. Of several lines, the first and
 * the last: a database error prints the values it was given in between. OpenAI's JSON answer gives its message instead.
 */
export function safeError(error: string | null) {
  if (!error) return null;
  const lines = error.split("\n").map((l) => l.trim().slice(0, 500)).filter(Boolean);
  const openai = /^(.*\bOpenAI \d{3}: )\{$/.exec(lines[0] ?? "")?.[1];
  const message = openai && /"message":\s*"((?:[^"\\]|\\.)*)/.exec(error)?.[1]?.slice(0, 500);
  const text = message ? openai + message : lines.length > 1 ? `${lines[0]} … ${lines.at(-1)}` : (lines[0] ?? "");
  const safe = SECRETS.reduce((t, [find, by]) => t.replace(find, by), text);
  return safe.length > 200 ? `${safe.slice(0, 199)}…` : safe;
}

/** What an e-mail is, from its subject, which is never sent on: a sign-in mail's subject holds the code. */
export function emailAbout({ subject, ref }: { subject: string; ref: string | null }): EmailAbout {
  if (ref?.startsWith("digest:")) return "digest";
  if (/^\d{6} /.test(subject)) return "code";
  if (subject.startsWith("You're invited")) return "invitation";
  return subject === "Reset your password" ? "password-reset" : "other";
}

/**
 * One page of a log, newest first, for the platform or one workspace, narrowed to some people (`actorIds`, from a
 * search) and a period (`days`). Keyset paged: `before` is the last row of the page before. `total` counts every
 * matching row, the audit log's up to LOG_COUNT_MAX (`capped`): it is never pruned.
 * The texts of runs, agent log lines and AI calls can quote a customer's content, so they are sent only for one workspace
 * (whose opening the route records); platform-wide, a row says just that it has one (`textHidden`). Audit rows carry
 * none: an action, and the kind and id of what it was done to. A job's error follows the same rule; one of a job that
 * belongs to no workspace (mail, the daily run) is always sent, as there is nothing to pick. Never a job's payload, nor
 * an e-mail's subject or body. E-mails belong to no workspace and carry no person, only an address, matched by `to`.
 * ponytail: jobs and e-mails have no index on createdAt alone, so a page reads the whole table; finished ones go after
 * 30 days, so that is fine to a few hundred thousand rows. Past that, add the index.
 */
export async function platformLogs({ kind, workspaceId, actorIds, to, status, includeTests = false, days = null, before }: { kind: LogKind; workspaceId?: string; actorIds?: string[]; to?: string; status?: string; includeTests?: boolean; days?: number | null; before?: Cursor }) {
  const take = PAGE + 1; // one extra tells whether there's an older page
  const orderBy = [{ createdAt: "desc" as const }, { id: "desc" as const }];
  const wsFilter = workspaceId ? { workspaceId } : {};
  const period = days ? { createdAt: { gte: since(days) } } : {};
  const who = actorIds ? { in: actorIds } : undefined;
  const ok = (v: string | undefined) => (v && LOG_FILTERS[kind].some((f) => f.value === v) ? v : undefined);
  const s = ok(status);
  const text = (field: string, value: string | null) => ({ [field]: workspaceId ? value : null, textHidden: !workspaceId && !!value });

  let rows: { id: string | number; at: Date; workspaceId: string | null; brandId: string | null; userId: string | null; [k: string]: unknown }[];
  let total: number;
  let capped = false;
  if (kind === "audit") {
    const actionPrefix: Record<string, string[]> = { auth: ["auth."], platform: ["platform.", "ai_model.", "ai_tier.", "plan.set"], content: ["content.", "approval.", "publish"], member: ["member", "role", "invitation"] };
    const where: Prisma.AuditEventWhereInput = { ...wsFilter, ...period, ...(who ? { actorUserId: who } : {}), ...(s ? { OR: actionPrefix[s].map((p) => ({ action: { startsWith: p } })) } : {}) };
    const [r, n] = await Promise.all([prisma.auditEvent.findMany({ where: { AND: [where, olderThan(before)] }, orderBy, take, select: AUDIT_COLUMNS }), prisma.auditEvent.count({ where, take: LOG_COUNT_MAX + 1 })]);
    rows = r.map(auditRow);
    total = Math.min(n, LOG_COUNT_MAX);
    capped = n > LOG_COUNT_MAX;
  } else if (kind === "runs") {
    const where: Prisma.AgentRunWhereInput = { ...wsFilter, ...period, ...(who ? { triggeredByUserId: who } : {}), ...(s ? { status: s as "FAILED" } : {}) };
    const [r, n] = await Promise.all([
      prisma.agentRun.findMany({
        where: { AND: [where, olderThan(before)] }, orderBy, take,
        select: { id: true, workspaceId: true, brandId: true, agentKey: true, trigger: true, status: true, error: true, triggeredByUserId: true, createdAt: true, startedAt: true, finishedAt: true },
      }),
      prisma.agentRun.count({ where }),
    ]);
    rows = r.map((x) => ({ id: x.id, at: x.createdAt, workspaceId: x.workspaceId, brandId: x.brandId, userId: x.triggeredByUserId, agent: x.agentKey, trigger: x.trigger, status: x.status, ...text("error", x.error), seconds: x.startedAt && x.finishedAt ? Math.round((+x.finishedAt - +x.startedAt) / 1000) : null }));
    total = n;
  } else if (kind === "events") {
    // The Agent Log's id rises with time, so it is the cursor on its own.
    const where: Prisma.AgentEventWhereInput = { ...wsFilter, ...period, ...(who ? { run: { triggeredByUserId: who } } : {}), ...(s ? { level: s as "ERROR" } : {}) };
    const after = before && Number.isSafeInteger(Number(before.id)) ? { id: { lt: Number(before.id) } } : {};
    const [r, n] = await Promise.all([
      prisma.agentEvent.findMany({ where: { ...where, ...after }, orderBy: { id: "desc" }, take, select: { id: true, workspaceId: true, brandId: true, agentKey: true, level: true, message: true, createdAt: true } }),
      prisma.agentEvent.count({ where }),
    ]);
    rows = r.map((x) => ({ id: x.id, at: x.createdAt, workspaceId: x.workspaceId, brandId: x.brandId, userId: null, agent: x.agentKey, level: x.level, ...text("message", x.message) }));
    total = n;
  } else if (kind === "jobs") {
    const where: Prisma.JobWhereInput = { ...wsFilter, ...period, ...(s ? { status: s as JobStatus } : {}) };
    const [r, n] = await Promise.all([
      prisma.job.findMany({
        where: { AND: [where, olderThan(before)] }, orderBy, take,
        select: { id: true, workspaceId: true, brandId: true, type: true, status: true, runAt: true, attempts: true, maxAttempts: true, lastError: true, createdAt: true, updatedAt: true },
      }),
      prisma.job.count({ where }),
    ]);
    rows = r.map((x) => {
      const shown = !!workspaceId || !x.workspaceId;
      // A job out of tries that is picked up once more to clean up counts one more try than it may have.
      return { id: x.id, at: x.createdAt, workspaceId: x.workspaceId, brandId: x.brandId, userId: null, job: x.type, status: x.status, due: x.runAt, changed: x.updatedAt, tries: Math.min(x.attempts, x.maxAttempts), maxTries: x.maxAttempts, error: shown ? safeError(x.lastError) : null, textHidden: !shown && !!x.lastError };
    });
    total = n;
  } else if (kind === "email") {
    const where: Prisma.EmailOutboxWhereInput = { ...period, ...(to ? { to: { contains: to, mode: "insensitive" } } : {}), ...(s ? { status: s as EmailStatus } : {}) };
    const [r, n] = await Promise.all([
      prisma.emailOutbox.findMany({
        where: { AND: [where, olderThan(before)] }, orderBy, take,
        select: { id: true, to: true, subject: true, ref: true, status: true, attempts: true, error: true, sentAt: true, createdAt: true },
      }),
      prisma.emailOutbox.count({ where }),
    ]);
    rows = r.map((x) => ({ id: x.id, at: x.createdAt, workspaceId: null, brandId: null, userId: null, to: x.to || null, about: emailAbout(x), status: x.status, tries: x.attempts, sentAt: x.sentAt, error: safeError(x.error) }));
    total = n;
  } else {
    const where: Prisma.AiWorkflowRunWhereInput = { ...(workspaceId ? { workspaceId } : includeTests ? {} : { NOT: { workspaceId: TEST_WORKSPACE } }), ...period, ...(who ? { userId: who } : {}), ...(s === "flagged" ? { evalPassed: false } : s ? { status: s } : {}) };
    const [r, n] = await Promise.all([
      prisma.aiWorkflowRun.findMany({
        where: { AND: [where, olderThan(before)] }, orderBy, take,
        select: { id: true, workspaceId: true, brandId: true, userId: true, workflowId: true, tier: true, model: true, status: true, costUsd: true, latencyMs: true, inputTokens: true, outputTokens: true, evalPassed: true, error: true, createdAt: true },
      }),
      prisma.aiWorkflowRun.count({ where }),
    ]);
    rows = r.map((c) => ({ id: c.id, at: c.createdAt, workspaceId: c.workspaceId, brandId: c.brandId, userId: c.userId, task: c.workflowId, tier: c.tier, model: c.model, status: c.status, usd: c.costUsd === null ? null : num(c.costUsd), ms: c.latencyMs, tokens: (c.inputTokens ?? 0) + (c.outputTokens ?? 0), checks: c.evalPassed, ...text("error", c.error) }));
    total = n;
  }

  const hasMore = rows.length > PAGE;
  rows = rows.slice(0, PAGE);
  const names = await nameLookup(rows);
  return { total, capped, hasMore, next: hasMore ? cursorOf(rows[rows.length - 1]) : undefined, rows: rows.map((r) => ({ ...r, ...names(r) })) };
}

const AUDIT_COLUMNS = { id: true, createdAt: true, workspaceId: true, brandId: true, actorUserId: true, action: true, entityType: true, entityId: true } satisfies Prisma.AuditEventSelect;
const auditRow = (a: Prisma.AuditEventGetPayload<{ select: typeof AUDIT_COLUMNS }>) => ({ id: a.id, at: a.createdAt, workspaceId: a.workspaceId, brandId: a.brandId, userId: a.actorUserId, action: a.action, entityType: a.entityType, entityId: a.entityId });

/** The newest audit entries across the platform (the Overview), as the audit log shows them: no count, no pickers. */
export async function recentAudit(take: number) {
  const rows = (await prisma.auditEvent.findMany({ orderBy: [{ createdAt: "desc" }, { id: "desc" }], take, select: AUDIT_COLUMNS })).map(auditRow);
  const names = await nameLookup(rows);
  return rows.map((r) => ({ ...r, ...names(r) }));
}

type Named = { userId?: string | null; workspaceId?: string | null; brandId?: string | null };
/** Names for the ids on a page of rows: people by email (incl. ones who've left), projects and workspaces. */
export async function nameLookup(rows: Named[]) {
  const ids = (k: keyof Named) => [...new Set(rows.map((r) => r[k]).filter((x): x is string => !!x))];
  const [users, projects, spaces] = [ids("userId"), ids("brandId"), ids("workspaceId")];
  const [people, brands, workspaces] = await Promise.all([
    users.length ? prisma.user.findMany({ where: { id: { in: users } }, select: { id: true, email: true } }) : [],
    projects.length ? prisma.brand.findMany({ where: { id: { in: projects } }, select: { id: true, displayName: true } }) : [],
    spaces.length ? prisma.workspace.findMany({ where: { id: { in: spaces } }, select: { id: true, name: true } }) : [],
  ]);
  const person = new Map(people.map((p) => [p.id, p.email]));
  const brand = new Map(brands.map((b) => [b.id, b.displayName]));
  const ws = new Map(workspaces.map((w) => [w.id, w.name]));
  return (r: Named) => ({
    who: r.userId ? (person.get(r.userId) ?? "(deleted user)") : null,
    workspace: r.workspaceId === TEST_WORKSPACE ? "Test runs" : r.workspaceId ? (ws.get(r.workspaceId) ?? "(deleted workspace)") : null,
    brand: r.brandId ? (brand.get(r.brandId) ?? "(deleted project)") : null,
  });
}

/**
 * Every workspace, for the workspace picker (Logs, Activity).
 * ponytail: one <select> is fine into the low thousands of workspaces; past that, search like the person filter.
 */
export async function pickerOptions() {
  return { workspaces: await prisma.workspace.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }) };
}

/**
 * The ids of people whose email or name contains `who` (deleted accounts too: their activity is still theirs), or
 * undefined for no person filter.
 * ponytail: the first 200 matches; a search that broad is a typo, not a filter.
 */
export async function peopleMatching(who?: string) {
  const needle = who?.trim();
  if (!needle) return undefined;
  const people = await prisma.user.findMany({ where: { OR: [{ email: { contains: needle, mode: "insensitive" } }, { name: { contains: needle, mode: "insensitive" } }] }, select: { id: true }, take: 200 });
  return people.map((p) => p.id);
}

// ── Audit of admin views ────────────────────────────────────────────────────

const VIEW_COLLAPSE_MS = 10 * 60_000;
type View = { actorUserId: string; action: string; entityType: string; entityId: string; workspaceId?: string };

/**
 * One row per admin and thing opened per 10 minutes. The reads themselves call this and wait for it: if the record can't
 * be written the read fails too (a 500), because customer data must not be shown without a trace.
 * One workspace page makes about five reads at once, so the first writer holds a lock and the rest find its row.
 */
async function recordView(view: View, exists: () => Promise<unknown>) {
  const { actorUserId, action, entityId } = view;
  const recorded = (db: Pick<typeof prisma, "auditEvent">) =>
    db.auditEvent.findFirst({ where: { actorUserId, action, entityId, createdAt: { gt: new Date(Date.now() - VIEW_COLLAPSE_MS) } }, select: { id: true } });
  if ((await recorded(prisma)) || !(await exists())) return;
  await prisma.$transaction(async (tx) => {
    // The transaction's own timeout doesn't end a wait for the lock; this does, if its holder hangs.
    await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`admin-view:${actorUserId}:${entityId}`}))`;
    if (!(await recorded(tx))) await tx.auditEvent.create({ data: view });
  }, { maxWait: 10_000, timeout: 10_000 });
}

/**
 * Opening someone's workspace is recorded in its audit log, so platform-admin access to customer data leaves a trace.
 * Every read of one workspace's rows calls it. An id with no workspace (a typo, the test set's "eval") records nothing;
 * the app never deletes a workspace, so no customer's rows are read that way.
 */
export const recordWorkspaceView = (workspaceId: string, viewerUserId: string) =>
  recordView({ workspaceId, actorUserId: viewerUserId, action: "platform.workspace_viewed", entityType: "Workspace", entityId: workspaceId }, () =>
    prisma.workspace.findUnique({ where: { id: workspaceId }, select: { id: true } }));

/** Opening a person's page is recorded too (no workspace: it spans them). */
export const recordPersonView = (userId: string, viewerUserId: string) =>
  recordView({ actorUserId: viewerUserId, action: "platform.person_viewed", entityType: "User", entityId: userId }, () =>
    prisma.user.findUnique({ where: { id: userId }, select: { id: true } }));

/** Reading what customers reported: one row for the whole page, with nothing from the messages. */
export const recordRequestsView = (viewerUserId: string) =>
  recordView({ actorUserId: viewerUserId, action: "platform.requests_viewed", entityType: "SupportRequest", entityId: "list" }, async () => true);
