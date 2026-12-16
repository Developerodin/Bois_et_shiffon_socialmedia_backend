-- Why a connection stopped working (an ACCOUNT_PROBLEMS id), and, for the notices about it that come later, their kind
-- and each person's switch. Additive only: old code never selects or writes the columns, the default fills existing
-- users, and nothing writes the new kind yet (Postgres can't use an enum value in the transaction that adds it).
ALTER TABLE "IntegrationConnection" ADD COLUMN "problem" TEXT;
ALTER TABLE "User" ADD COLUMN "problemNotices" BOOLEAN NOT NULL DEFAULT true;
ALTER TYPE "NotificationKind" ADD VALUE 'ACCOUNT_PROBLEM';
