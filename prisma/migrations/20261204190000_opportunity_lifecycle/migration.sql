-- Idea lifecycle (server/content/idea-lifecycle.ts). Additive: no existing status changes. NEW, SHORTLISTED,
-- DISMISSED and PLANNED keep their meaning; the new values are used only by later writes (Postgres can't use an
-- enum value in the transaction that adds it, so nothing below reads them).
ALTER TYPE "OpportunityStatus" ADD VALUE 'SNOOZED';
ALTER TYPE "OpportunityStatus" ADD VALUE 'EXPIRED';
ALTER TYPE "OpportunityStatus" ADD VALUE 'NEEDS_REFRESH';

ALTER TABLE "Opportunity"
  ADD COLUMN "statusAt" TIMESTAMP(3),
  ADD COLUMN "statusByUserId" TEXT,
  ADD COLUMN "snoozedUntil" TIMESTAMP(3),
  ADD COLUMN "dismissReason" TEXT,
  ADD COLUMN "windowStartsAt" TIMESTAMP(3),
  ADD COLUMN "windowEndsAt" TIMESTAMP(3),
  ADD COLUMN "validUntil" TIMESTAMP(3),
  ADD COLUMN "timingWhy" TEXT,
  ADD COLUMN "evidenceAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Existing ideas: their evidence dates from Scout's last write of them (updatedAt; a status change also moves it, so
-- this errs late, never early). statusAt/statusByUserId stay null: who made past changes is in AuditEvent, not here.
-- validUntil stays null (evergreen): the free-text timing ("before 15 Nov") is not parsed, so no existing idea expires.
UPDATE "Opportunity" SET "evidenceAt" = "updatedAt";

CREATE INDEX "Opportunity_status_snoozedUntil_idx" ON "Opportunity"("status", "snoozedUntil");
CREATE INDEX "Opportunity_status_validUntil_idx" ON "Opportunity"("status", "validUntil");
