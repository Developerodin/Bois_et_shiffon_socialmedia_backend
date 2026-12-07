-- Rolls back 20261204190000_opportunity_status_values and 20261204190100_opportunity_lifecycle by hand (Prisma has no
-- down migrations). Roll the app code back first (code from before the lifecycle reads none of these columns; code
-- after it fails without them). The script is one transaction and deletes both rows from "_prisma_migrations" itself,
-- so a later `prisma migrate deploy` applies them again. Run: psql -v ON_ERROR_STOP=1 -f <this file>.
-- Lifecycle statuses map back to the nearest of the four: SNOOZED and NEEDS_REFRESH → NEW (still to decide),
-- EXPIRED and ARCHIVED → DISMISSED (out of recommendations). The AuditEvent rows keep what each idea was.
BEGIN;
UPDATE "Opportunity" SET status = 'NEW' WHERE status IN ('SNOOZED', 'NEEDS_REFRESH');
UPDATE "Opportunity" SET status = 'DISMISSED' WHERE status IN ('EXPIRED', 'ARCHIVED');
DROP INDEX IF EXISTS "ContentItem_opportunityId_idx";
DROP INDEX IF EXISTS "Opportunity_workspaceId_brandId_status_evidenceAt_idx";
DROP INDEX IF EXISTS "Opportunity_status_snoozedUntil_idx";
DROP INDEX IF EXISTS "Opportunity_status_validUntil_idx";
ALTER TABLE "Opportunity"
  DROP COLUMN "statusAt", DROP COLUMN "statusByUserId", DROP COLUMN "snoozedUntil", DROP COLUMN "dismissReason",
  DROP COLUMN "timingKind", DROP COLUMN "windowStartsAt", DROP COLUMN "windowEndsAt", DROP COLUMN "validUntil",
  DROP COLUMN "timingWhy", DROP COLUMN "evidenceAt";
DROP TYPE "OpportunityTimingKind";
-- Postgres can't drop enum values: recreate the type with the four.
ALTER TYPE "OpportunityStatus" RENAME TO "OpportunityStatus_old";
CREATE TYPE "OpportunityStatus" AS ENUM ('NEW', 'SHORTLISTED', 'DISMISSED', 'PLANNED');
ALTER TABLE "Opportunity" ALTER COLUMN status DROP DEFAULT;
ALTER TABLE "Opportunity" ALTER COLUMN status TYPE "OpportunityStatus" USING status::text::"OpportunityStatus";
ALTER TABLE "Opportunity" ALTER COLUMN status SET DEFAULT 'NEW';
DROP TYPE "OpportunityStatus_old";
DELETE FROM "_prisma_migrations" WHERE migration_name IN ('20261204190000_opportunity_status_values', '20261204190100_opportunity_lifecycle');
COMMIT;
