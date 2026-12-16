-- Why a connection stopped working (an ACCOUNT_PROBLEMS id), and, for the notices about it that come later, their kind
-- and each person's switch. Additive only: old code never selects or writes the columns, the default fills existing
-- users, and nothing writes the new kind yet (Postgres can't use an enum value in the transaction that adds it).
--
-- Fail fast instead of making every page wait behind this: an AskCart renewal can hold a row of IntegrationConnection for
-- 45 s. The file is one transaction, so a timeout leaves nothing behind: `prisma migrate resolve --rolled-back
-- 20261216100000_account_problem`, then deploy again.
SET lock_timeout = '5s';

ALTER TABLE "IntegrationConnection" ADD COLUMN "problem" TEXT;
ALTER TABLE "User" ADD COLUMN "problemNotices" BOOLEAN NOT NULL DEFAULT true;
ALTER TYPE "NotificationKind" ADD VALUE 'ACCOUNT_PROBLEM';
