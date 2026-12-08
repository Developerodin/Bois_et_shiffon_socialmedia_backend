-- Invitations read their email's status by recipient (inviteEmailStatuses): without this index that read scans the
-- whole outbox. One statement alone in this file on purpose: Prisma sends a migration as one script, Postgres runs a
-- script of several statements as one implicit transaction, and CREATE INDEX CONCURRENTLY refuses that. Alone, it
-- builds without blocking the outbox's writes.
-- If the build fails it leaves an INVALID index, which IF NOT EXISTS would then skip: drop it first
-- (DROP INDEX CONCURRENTLY "EmailOutbox_to_createdAt_idx"), run prisma migrate resolve --rolled-back
-- 20261208100200_email_outbox_to_index, then migrate deploy again.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "EmailOutbox_to_createdAt_idx" ON "EmailOutbox"("to", "createdAt");
