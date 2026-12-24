import type { Prisma, PrismaClient } from "@prisma/client";
import { isStory } from "@/server/content/post-type";
import { onlyMediaBlockers } from "@/server/stories/media-checks";

/**
 * The rewrite cap (owner answer 4, 2026-11-27): after a Quality blocker the Creator rewrites a draft by itself at most
 * twice; then the post "needs attention": it stays in DRAFT_REVIEW with its blocking check, the automatic runs leave it
 * alone, and a person reads the findings and presses Rewrite (one Creator run for that post, the content route's
 * `rewrite` action) or fixes it themselves.
 *
 * Derived from the post's versions, not stored: no new status or column (mobile and every status list stay as they
 * are; BLOCKED already means "a story the writer failed on" and is left to that). The count restarts at a person's own
 * version and at an approver's send-back.
 */
export const MAX_AUTO_REWRITES = 2;

/** One version, oldest first: who wrote it and whether its latest check found a blocker. */
export type VersionStep = { version: number; createdBy: string; blocked: boolean };

/**
 * blockedRewrites(versions, sentBack) → how many agent versions since the last person's version or send-back were
 * written to fix a blocked version. `sentBack`: the version numbers an approver asked changes on. A Rewrite a person
 * pressed counts too, so a post blocked again after it still needs attention (no third automatic run).
 */
export function blockedRewrites(versions: VersionStep[], sentBack: Iterable<number> = []): number {
  const back = new Set(sentBack);
  const sorted = [...versions].sort((a, b) => a.version - b.version);
  let count = 0;
  for (let i = 1; i < sorted.length; i++) {
    const v = sorted[i]!;
    const prev = sorted[i - 1]!;
    if (v.createdBy !== "agent" || back.has(prev.version)) count = 0; // a person's version, or the approver's send-back's rewrite
    else if (prev.blocked) count++;
  }
  return count;
}

/** The cap is reached: the automatic runs stop rewriting this post. */
export const capReached = (rewrites: number) => rewrites >= MAX_AUTO_REWRITES;

/** A check's blockers are all ones only a person can fix (product-checks.ts `person`): rewriting the text can't help. */
export const personOnlyBlockers = (results: unknown) => {
  const blockers = (Array.isArray(results) ? results : []).filter((r): r is { status: string; person?: boolean } => !!r && typeof r === "object" && r.status === "blocker");
  return blockers.length > 0 && blockers.every((r) => r.person === true);
};

/**
 * rewriteCantHelp(channel, results) → a new draft can't clear this check's blockers: they are all a person's to fix
 * (personOnlyBlockers), or a story's are all about its media (stories/writer.ts onlyMediaBlockers). The Creator skips
 * such posts, so a Rewrite would do nothing: the content route refuses it (409) and the post shows no Rewrite button.
 */
export function rewriteCantHelp(channel: string, results: unknown): boolean {
  const rows = (Array.isArray(results) ? results : []) as { check: string; status: string }[];
  return personOnlyBlockers(rows) || (isStory(channel) && onlyMediaBlockers(rows));
}

/**
 * needsAttention(row) → the post is out of automatic rewrites and waits for a person: an agent's blocked DRAFT_REVIEW draft
 * (the caller leaves out a person's, whose check is advice: draft-author.ts)
 * rewritten twice for its blockers, not one an approver sent back (the Creator rewrites that from their note) nor a
 * story blocked only for its media (the Creator leaves that to a person and the post says so itself). The same
 * exclusions as the Creator's automatic runs (creator.ts `blocked`).
 */
export function needsAttention(
  row: { status: string; channel: string; versions: { id: string; checks: { overall: string; results: unknown }[] }[]; decisions: { verdict: string; contentVersionId: string }[] },
  rewrites: number,
): boolean {
  const v = row.versions[0];
  const check = v?.checks[0];
  if (row.status !== "DRAFT_REVIEW" || check?.overall !== "BLOCKER") return false;
  const sentBack = row.decisions[0]?.verdict === "CHANGES_REQUESTED" && row.decisions[0].contentVersionId === v!.id;
  const storyMediaOnly = isStory(row.channel) && onlyMediaBlockers((Array.isArray(check.results) ? check.results : []) as { check: string; status: string }[]);
  return !sentBack && !storyMediaOnly && capReached(rewrites);
}

type Db = Pick<PrismaClient, "contentVersion" | "approvalDecision"> | Prisma.TransactionClient;

/**
 * blockedRewriteCounts(db, itemIds) → blockedRewrites per post, in two reads (every version with its latest check's
 * result, and the send-backs). For the posts whose latest check blocked only: the Creator's automatic runs and the
 * content list. ponytail: reads every version of those posts; a post rewritten hundreds of times would want a
 * per-item counter.
 */
export async function blockedRewriteCounts(db: Db, itemIds: string[]): Promise<Map<string, number>> {
  const ids = [...new Set(itemIds)];
  if (!ids.length) return new Map();
  const [versions, decisions] = await Promise.all([
    db.contentVersion.findMany({
      where: { contentItemId: { in: ids } },
      select: { id: true, contentItemId: true, version: true, createdBy: true, checks: { orderBy: { createdAt: "desc" }, take: 1, select: { overall: true } } },
    }),
    db.approvalDecision.findMany({ where: { contentItemId: { in: ids }, verdict: "CHANGES_REQUESTED" }, select: { contentItemId: true, contentVersionId: true } }),
  ]);
  const numberOf = new Map(versions.map((v) => [v.id, v.version]));
  const out = new Map<string, number>();
  for (const id of ids) {
    const steps = versions.filter((v) => v.contentItemId === id).map((v) => ({ version: v.version, createdBy: v.createdBy, blocked: v.checks[0]?.overall === "BLOCKER" }));
    const back = decisions.filter((d) => d.contentItemId === id).flatMap((d) => (numberOf.has(d.contentVersionId) ? [numberOf.get(d.contentVersionId)!] : []));
    out.set(id, blockedRewrites(steps, back));
  }
  return out;
}
