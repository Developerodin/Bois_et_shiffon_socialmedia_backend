-- Idea lifecycle columns. Additive: every existing idea keeps its status at migration (NEW, SHORTLISTED, DISMISSED and
-- PLANNED keep their meaning), and none expires (validUntil stays null). At the first daily sweep, a NEW idea marked
-- EVERGREEN below whose evidenceAt is older than 90 days moves to NEEDS_REFRESH (shown in To review; owner accepted).
CREATE TYPE "OpportunityTimingKind" AS ENUM ('TIMELY', 'EVERGREEN', 'UNKNOWN');

ALTER TABLE "Opportunity"
  ADD COLUMN "statusAt" TIMESTAMP(3),
  ADD COLUMN "statusByUserId" TEXT,
  ADD COLUMN "snoozedUntil" TIMESTAMP(3),
  ADD COLUMN "dismissReason" TEXT,
  ADD COLUMN "timingKind" "OpportunityTimingKind" NOT NULL DEFAULT 'UNKNOWN',
  ADD COLUMN "windowStartsAt" TIMESTAMP(3),
  ADD COLUMN "windowEndsAt" TIMESTAMP(3),
  ADD COLUMN "validUntil" TIMESTAMP(3),
  ADD COLUMN "timingWhy" TEXT,
  ADD COLUMN "evidenceAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- evidenceAt: when Scout last found the idea: its run (agentRunId moves to the run that found it again), else when it
-- was created. Not updatedAt: a person's status change moves that.
UPDATE "Opportunity" o SET "evidenceAt" = COALESCE((SELECT r."createdAt" FROM "AgentRun" r WHERE r.id = o."agentRunId"), o."createdAt");
-- timingKind: EVERGREEN where the free-text timing says so, with the words of shared/idea-signals.ts EVERGREEN_WORDS as of
-- 2026-12-04 (a one-time backfill: a later change to that list doesn't change this); every other idea stays UNKNOWN. No date is parsed from the text, so validUntil stays
-- null and no existing idea expires; an UNKNOWN idea never goes to NEEDS_REFRESH either.
UPDATE "Opportunity" SET "timingKind" = 'EVERGREEN'
WHERE lower("timing") LIKE ANY (ARRAY['%evergreen%', '%any time%', '%anytime%', '%toujours%', '%toute l''année%', '%all year%']);
-- statusAt/statusByUserId: the latest opportunity.* AuditEvent for the idea (the PATCH route wrote one per change).
UPDATE "Opportunity" o SET "statusAt" = a."createdAt", "statusByUserId" = a."actorUserId"
FROM (
  SELECT DISTINCT ON ("entityId") "entityId", "createdAt", "actorUserId"
  FROM "AuditEvent"
  WHERE "entityType" = 'Opportunity' AND "action" LIKE 'opportunity.%'
  ORDER BY "entityId", "createdAt" DESC
) a
WHERE a."entityId" = o."id";

-- The list's recent and overlooked sorts (evidenceAt) per brand and status, as [..., status, score] serves best.
CREATE INDEX "Opportunity_workspaceId_brandId_status_evidenceAt_idx" ON "Opportunity"("workspaceId", "brandId", "status", "evidenceAt");
CREATE INDEX "Opportunity_status_snoozedUntil_idx" ON "Opportunity"("status", "snoozedUntil");
CREATE INDEX "Opportunity_status_validUntil_idx" ON "Opportunity"("status", "validUntil");

-- The posts an idea became (the list's postIds, GET of one idea).
CREATE INDEX "ContentItem_opportunityId_idx" ON "ContentItem"("opportunityId");
