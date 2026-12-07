-- Idea lifecycle statuses (server/content/idea-lifecycle.ts), in their own migration: Postgres can't use an enum value
-- in the transaction that adds it. No existing idea changes status.
ALTER TYPE "OpportunityStatus" ADD VALUE 'SNOOZED';
ALTER TYPE "OpportunityStatus" ADD VALUE 'EXPIRED';
ALTER TYPE "OpportunityStatus" ADD VALUE 'NEEDS_REFRESH';
ALTER TYPE "OpportunityStatus" ADD VALUE 'ARCHIVED';
