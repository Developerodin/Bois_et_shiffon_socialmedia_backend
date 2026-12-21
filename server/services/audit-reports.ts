import type { AuditKind, AuditReport, Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { enqueueJob } from "@/server/jobs/queue";
import type { Finding } from "@/server/seo/checks";
import { FINDING_CLEAR_JOB, FINDING_TASKS_JOB } from "@/server/seo/finding-tasks";

/**
 * How scores are worked out, on every new report. Raise it when a change moves scores with no change to the site: a trend
 * across two versions means nothing. Reports from before it was stored are version 1.
 */
export const SCORING_VERSION = 2;
export const scoringVersion = (metrics: Prisma.JsonValue) => (metrics as { scoringVersion?: number } | null)?.scoringVersion ?? 1;

/** robots.txt kept the audit off the site: the row's score column holds a number (it can't be null) that means nothing. */
export const robotsBlocked = (metrics: Prisma.JsonValue) => (metrics as { robotsBlocked?: boolean } | null)?.robotsBlocked === true;
/** The score to show, compare or tell the AI; null = none. Never read AuditReport.score without it. */
export const reportScore = (r: Pick<AuditReport, "score" | "metrics">) => (robotsBlocked(r.metrics) ? null : r.score);

export async function saveAuditReport(input: {
  workspaceId: string;
  brandId: string;
  kind: AuditKind;
  score: number;
  summary: string;
  findings: Finding[];
  metrics: Prisma.InputJsonObject;
  agentRunId: string;
}) {
  // A report queues the jobs that close the tasks of findings it no longer lists and make tasks of the new ones, in the
  // same transaction (so a saved report always gets its jobs); the agent run never waits for them.
  return prisma.$transaction(async (tx) => {
    const previous = await tx.auditReport.findFirst({
      where: { workspaceId: input.workspaceId, brandId: input.brandId, kind: input.kind }, orderBy: { createdAt: "desc" }, select: { metrics: true },
    });
    // A blocked report has no score to compare, so it passes on the change it stands in front of.
    const before = previous?.metrics as { scoringChanged?: boolean } | null | undefined;
    const changed = previous && (scoringVersion(previous.metrics) !== SCORING_VERSION || (robotsBlocked(previous.metrics) && before?.scoringChanged));
    const metrics = { ...input.metrics, scoringVersion: SCORING_VERSION, ...(changed && { scoringChanged: true }) };
    const report = await tx.auditReport.create({
      data: { ...input, metrics, score: Math.round(Math.min(100, Math.max(0, input.score))), findings: input.findings as Prisma.InputJsonValue },
    });
    const scope = { workspaceId: input.workspaceId, brandId: input.brandId };
    const payload = { ...scope, reportId: report.id };
    await enqueueJob({ type: FINDING_CLEAR_JOB, ...scope, payload, idempotencyKey: `finding-clear:${report.id}` }, tx);
    await enqueueJob({ type: FINDING_TASKS_JOB, ...scope, payload, idempotencyKey: `finding-tasks:${report.id}` }, tx);
    return report;
  });
}

/** Latest report per kind for one brand. */
export async function latestAuditReports(workspaceId: string, brandId: string) {
  const [seo, geo] = await Promise.all(
    (["SEO", "GEO"] as const).map((kind) =>
      prisma.auditReport.findFirst({ where: { workspaceId, brandId, kind }, orderBy: { createdAt: "desc" } }),
    ),
  );
  return { seo, geo };
}

export const toAuditDto = (r: AuditReport | null) =>
  r && {
    id: r.id,
    kind: r.kind,
    score: reportScore(r),
    summary: r.summary,
    findings: r.findings,
    metrics: r.metrics,
    agentRunId: r.agentRunId,
    createdAt: r.createdAt.toISOString(),
  };
