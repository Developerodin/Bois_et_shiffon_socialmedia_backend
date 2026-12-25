import type { Prisma } from "@prisma/client";
import { isStory } from "@/server/content/post-type";

/**
 * Who wrote a post's latest draft, by its words (owner, 2026-12-16): the quality check runs by itself, and can block,
 * only on words an agent wrote; a draft a person wrote waits for approval at once and its check is optional advice.
 * ContentVersion.createdBy alone can't say it: it names whoever saved the version, also one who only added a picture to
 * the agent's draft. So a person's version counts as theirs unless an agent's version of the post has the same words.
 *
 * The one rule for the posts list, the post view, decide, Track, tasks and the agents. Studio reels and stories keep
 * the check they always had: they never count as a person's draft here.
 * Ceiling: changing one word makes the draft the person's, as the owner's rule says; who changed what stays in the history.
 */

type Draft = { createdBy: string; body: unknown };
/** A post with its newest version first (the other versions may be left out). */
export type AuthoredPost = { id: string; channel: string; studio: boolean; versions: readonly Draft[] };
type Db = Pick<Prisma.TransactionClient, "contentVersion">;

/**
 * The words of a draft that go out: its caption, hashtags and pin title, whatever their spacing and the hashtags'
 * order. A pin without a title posts its hook as one (shared pinTitleOf), so the hook counts there. Its other notes
 * (the hook elsewhere, slides, script), alt text, pictures, video, pin link and products aren't: changing only
 * those leaves an agent's draft the agent's, so it can't be used to get past the check.
 */
export function draftWords(channel: string, body: unknown): string {
  const b = (body ?? {}) as { caption?: unknown; hashtags?: unknown; pinTitle?: unknown; hook?: unknown };
  const text = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");
  const tags = (Array.isArray(b.hashtags) ? b.hashtags : []).map((h) => text(h).replace(/^#+/, "").toLowerCase()).filter(Boolean);
  return JSON.stringify([text(b.caption), [...new Set(tags)].sort(), text(b.pinTitle) || (channel === "PINTEREST_PIN" ? text(b.hook) : "")]);
}

/** The posts among `posts` whose latest draft a person wrote. One read, and none when an agent saved every latest draft. */
export async function personDrafts(db: Db, posts: readonly AuthoredPost[]): Promise<Set<string>> {
  const mine = posts.filter((p) => !p.studio && !isStory(p.channel) && p.versions[0] && p.versions[0].createdBy !== "agent");
  if (!mine.length) return new Set();
  const written = await db.contentVersion.findMany({ where: { contentItemId: { in: mine.map((p) => p.id) }, createdBy: "agent" }, select: { contentItemId: true, body: true } });
  const channels = new Map(mine.map((p) => [p.id, p.channel]));
  const agents = new Set(written.map((v) => `${v.contentItemId} ${draftWords(channels.get(v.contentItemId)!, v.body)}`));
  return new Set(mine.filter((p) => !agents.has(`${p.id} ${draftWords(p.channel, p.versions[0]!.body)}`)).map((p) => p.id));
}

/** The audit action of a chosen main version (publishing.ts makeMainVersion); its metadata: MainChoice. */
export const MAIN_VERSION = "content.version.main";
/** `version`: the copy made of `from`, which took over from `replaced`. `approvalKept`: `from`'s approval still held. `type`: the post's type came back with it (post-type.ts). */
export type MainChoice = { version: number; from: number; replaced: number; approvalKept: boolean; type?: { from: string; to: string; version: number } };
/** Every main version chosen on these posts, newest first, with who chose it and when. */
export async function mainChoices(db: Pick<Prisma.TransactionClient, "auditEvent">, scope: { workspaceId: string; brandId: string }, itemIds: readonly string[]) {
  if (!itemIds.length) return [];
  const rows = await db.auditEvent.findMany({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, entityType: "ContentItem", entityId: { in: [...itemIds] }, action: MAIN_VERSION }, orderBy: { createdAt: "desc" }, select: { entityId: true, actorUserId: true, createdAt: true, metadata: true } });
  return rows.map((r) => ({ itemId: r.entityId, by: r.actorUserId, at: r.createdAt, ...(r.metadata as unknown as MainChoice) }));
}

type Decision = { verdict: string; contentVersionId: string };
/**
 * A decision's note as this reader may see it. The team's words on changes or a rejection are the team's: a client reads
 * only their own, as with messages (post-messages.ts). Every answer to a person that carries a note goes through here;
 * the agents read the stored one.
 */
export const noteFor = (reader: { userId?: string; clientReviewer?: boolean }, d: { verdict: string; note: string | null; userId: string }) =>
  reader.clientReviewer && d.verdict !== "APPROVED" && d.userId !== reader.userId ? null : d.note;

/** The approver asked for changes on this very draft (`last`: the post's newest decision). */
export const sentBack = (last: Decision | null | undefined, versionId: string) => last?.verdict === "CHANGES_REQUESTED" && last.contentVersionId === versionId;

/**
 * The status to read a post at. A person's draft saved before the check became optional can still sit at DRAFT_REVIEW
 * (blocked, or never checked): it reads as awaiting approval, unless an approver sent it back. Nothing is written here;
 * the daily sweep moves the row (person-drafts.ts settlePersonDrafts), or a decision or a save before it.
 */
export const standingOf = <S extends string>(status: S, byPerson: boolean, isSentBack: boolean): S | "AWAITING_APPROVAL" =>
  status === "DRAFT_REVIEW" && byPerson && !isSentBack ? "AWAITING_APPROVAL" : status;

/**
 * Where the latest draft stands for a decision. `status`: the post's, except that a person's draft left at review reads
 * as awaiting approval (standingOf). `checkOptional`: a person wrote it, so its quality check is advice. `blocked`: an
 * agent's draft whose finished check found a blocker, which an approver can approve anyway, send back or reject. Not a
 * Studio reel's or a story's, nor one already sent back (the Creator is rewriting it).
 */
export async function draftStanding(
  db: Pick<Prisma.TransactionClient, "contentVersion" | "approvalDecision">,
  item: { id: string; status: string; channel: string; studio: boolean },
  latest: { id: string; createdBy: string; body: unknown; checks: { overall: string }[] } | null,
) {
  if (!latest) return { status: item.status, checkOptional: false, blocked: false };
  const checkOptional = (await personDrafts(db, [{ id: item.id, channel: item.channel, studio: item.studio, versions: [latest] }])).has(item.id);
  const failed = !checkOptional && !item.studio && !isStory(item.channel) && latest.checks[0]?.overall === "BLOCKER";
  if (item.status !== "DRAFT_REVIEW" || !(checkOptional || failed)) return { status: item.status, checkOptional, blocked: false };
  const back = sentBack(await db.approvalDecision.findFirst({ where: { contentItemId: item.id }, orderBy: { createdAt: "desc" }, select: { verdict: true, contentVersionId: true } }), latest.id);
  return { status: standingOf(item.status, checkOptional, back), checkOptional, blocked: failed && !back };
}

/** checkOptional and the status to read, for posts at DRAFT_REVIEW known only by id (Track, tasks, notices). */
export async function draftStandings(db: Pick<Prisma.TransactionClient, "contentItem" | "contentVersion">, ids: readonly string[]): Promise<Map<string, { checkOptional: boolean; status: string }>> {
  if (!ids.length) return new Map();
  const rows = await db.contentItem.findMany({
    where: { id: { in: [...ids] } },
    select: {
      id: true, channel: true, studio: true, status: true,
      versions: { orderBy: { version: "desc" }, take: 1, select: { id: true, createdBy: true, body: true } },
      decisions: { orderBy: { createdAt: "desc" }, take: 1, select: { verdict: true, contentVersionId: true } },
    },
  });
  const mine = await personDrafts(db, rows);
  return new Map(rows.map((r) => {
    const checkOptional = mine.has(r.id);
    return [r.id, { checkOptional, status: standingOf(r.status as string, checkOptional, !!r.versions[0] && sentBack(r.decisions[0], r.versions[0].id)) }];
  }));
}
