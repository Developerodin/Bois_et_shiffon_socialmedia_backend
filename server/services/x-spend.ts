import type { Prisma } from "@prisma/client";
import { TLDS } from "@/server/content/tlds";
import { prisma } from "@/server/db/prisma";
import { X_LINK_POST_COST, X_MONTH_LIMIT, X_POST_COST } from "@/server/integrations/x-api";
import type { PostDateWarning, XPostView } from "@/shared";

/**
 * What X posts cost each client (workspace) in a UTC month, against X_MONTH_LIMIT (owner, 2026-12-18). One XSpend row per
 * attempt: kept in one locked step just before the post is sent, taken back when X didn't post it (a refusal, a stop, or
 * a person saying so), and left when nobody can tell. Amounts are tenths of a US cent.
 */

// A dot after anything but a space or punctuation (a vowel sign or an invisible character too, as X's published rules),
// and what follows it: X makes a link of a "word.ending" whose ending is a real domain ending, and charges for it, also
// where our counter doesn't see one (X_LINK knows the common endings). Other letters may follow the ending directly
// (brand.ca看看, 例え.みんなです). When in doubt it counts as a link: the limit is then reached early.
const ENDING = /(?<=[^\s\p{P}\p{Z}]|[_-])\.([\p{L}\p{M}\p{N}-]{2,63})/gu;
const LATIN_START = /^[a-z]+(?![\p{Script=Latin}\p{M}])/iu;
const isEnding = (end: string) => {
  if (TLDS.has(end) || TLDS.has(LATIN_START.exec(end)?.[0] ?? "")) return true;
  return !/^\p{Script=Latin}/u.test(end) && Array.from(end).some((_, i, all) => TLDS.has(all.slice(0, i).join("")));
};
/** How many links X may make of a text. */
export function xLinks(text: string): number {
  const t = text.normalize("NFKC");
  return (t.match(/https?:\/\//gi)?.length ?? 0) + [...t.matchAll(ENDING)].filter(([, end]) => isEnding(end!.toLowerCase())).length;
}
export const hasXLink = (text: string) => xLinks(text) > 0;
export const xPostCost = (text: string) => (hasXLink(text) ? X_LINK_POST_COST : X_POST_COST);

const monthOf = (at: Date) => at.toISOString().slice(0, 7);
const monthName = (month: string, ahead = 0) =>
  new Intl.DateTimeFormat("en-GB", { month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(+month.slice(0, 4), +month.slice(5) - 1 + ahead)));
export const xLimitReached = (now = new Date()) =>
  `Nothing was posted. This month's X allowance is used up. Post it by hand, or schedule it for 1 ${monthName(monthOf(now), 1)} or later.`;

const spentIn = async (db: Prisma.TransactionClient, workspaceId: string, month: string) =>
  (await db.xSpend.aggregate({ where: { workspaceId, month }, _sum: { amount: true } }))._sum.amount ?? 0;

/**
 * Keeps `amount` for an attempt about to be sent; false when the client's month hasn't that much left. One at a time per
 * client and month, so two posts can't share the last cents. An attempt already kept (sent again after a renewed login)
 * isn't counted twice.
 */
export async function reserveXSpend(a: { id: string; workspaceId: string; brandId: string }, amount: number, now = new Date()): Promise<boolean> {
  const month = monthOf(now);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`x-spend:${a.workspaceId}:${month}`}))`;
    if (await tx.xSpend.findUnique({ where: { attemptId: a.id }, select: { id: true } })) return true;
    if ((await spentIn(tx, a.workspaceId, month)) + amount > X_MONTH_LIMIT) return false;
    await tx.xSpend.create({ data: { workspaceId: a.workspaceId, brandId: a.brandId, attemptId: a.id, month, amount } });
    return true;
  }, { maxWait: 10_000, timeout: 15_000 });
}

/** X didn't post it: what was kept goes back, once (there is one row). */
export const releaseXSpend = (db: Prisma.TransactionClient, attemptId: string) => db.xSpend.deleteMany({ where: { attemptId } });

const usd = (tenths: number) => tenths / 1000;
/** What a client's X posts cost so far this month, in US dollars. */
export async function xSpendThisMonth(workspaceId: string, now = new Date()) {
  const month = monthOf(now);
  return { used: usd(await spentIn(prisma, workspaceId, month)), limit: usd(X_MONTH_LIMIT), month };
}
/** The post view's `x.spend`. */
export const xSpendView = async (workspaceId: string, text: string, now = new Date()): Promise<NonNullable<XPostView["spend"]>> =>
  ({ ...(await xSpendThisMonth(workspaceId, now)), thisPost: usd(xPostCost(text)), hasLink: hasXLink(text) });

/** Whether a post going out `at` costs more than is left of that month (the view's month only: another has its own allowance). In tenths of a cent, as reserveXSpend counts. */
export const overXLimit = (s: NonNullable<XPostView["spend"]>, at: Date) => monthOf(at) === s.month && Math.round((s.used + s.thisPost) * 1000) > Math.round(s.limit * 1000);

const WARN_FROM = X_MONTH_LIMIT * 0.8; // $8 (owner, 2026-12-18)
/**
 * The warning for a post just booked on X in a month that is nearly used up, counting what is booked in it (this one
 * too). Booked anyway: what is left is only known when it goes out.
 */
export async function xSpendWarning(db: Prisma.TransactionClient, a: { workspaceId: string; connectionId: string; runAt: Date }): Promise<PostDateWarning[]> {
  if ((await db.integrationConnection.findFirst({ where: { id: a.connectionId }, select: { provider: true } }))?.provider !== "X") return [];
  const month = monthOf(a.runAt);
  const [y, m] = [+month.slice(0, 4), +month.slice(5)];
  const booked = await db.publicationAttempt.findMany({
    where: { workspaceId: a.workspaceId, provider: "X", status: "SCHEDULED", runAt: { gte: new Date(Date.UTC(y, m - 1)), lt: new Date(Date.UTC(y, m)) } },
    select: { target: true },
  });
  const total = (await spentIn(db, a.workspaceId, month)) + booked.reduce((sum, b) => sum + ((b.target as { x?: { cost?: number } } | null)?.x?.cost ?? X_POST_COST), 0);
  return total < WARN_FROM ? [] : [{ code: "xSpend", message: `About $${(total / 1000).toFixed(2)} is used or booked for ${monthName(month)}. This post may not go out by itself.` }];
}
