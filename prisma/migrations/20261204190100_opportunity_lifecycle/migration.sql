-- Idea lifecycle columns. Additive: every existing idea keeps its status (NEW, SHORTLISTED, DISMISSED and PLANNED keep
-- their meaning); nothing expires or moves at migration or at the first sweep (see timingKind below).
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
  ADD COLUMN "evidenceAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "campaignId" TEXT;

-- evidenceAt: when Scout last found the idea: its run (agentRunId moves to the run that found it again), else when it
-- was created. Not updatedAt: a person's status change moves that.
UPDATE "Opportunity" o SET "evidenceAt" = COALESCE((SELECT r."createdAt" FROM "AgentRun" r WHERE r.id = o."agentRunId"), o."createdAt");
-- timingKind: EVERGREEN where the free-text timing says so, with the words of shared/idea-signals.ts EVERGREEN_WORDS
-- (keep the two lists the same); every other idea stays UNKNOWN. No date is parsed from the text, so validUntil stays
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

CREATE INDEX "Opportunity_workspaceId_brandId_status_createdAt_idx" ON "Opportunity"("workspaceId", "brandId", "status", "createdAt");
CREATE INDEX "Opportunity_status_snoozedUntil_idx" ON "Opportunity"("status", "snoozedUntil");
CREATE INDEX "Opportunity_status_validUntil_idx" ON "Opportunity"("status", "validUntil");

-- The posts an idea became (the list's postIds, GET of one idea).
CREATE INDEX "ContentItem_opportunityId_idx" ON "ContentItem"("opportunityId");
