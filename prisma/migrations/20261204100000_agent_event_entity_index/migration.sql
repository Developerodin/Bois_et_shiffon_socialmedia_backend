-- A post's timeline reads its agents' events by entity (entityType = 'ContentItem', entityId = the post): without this
-- index that read scans the brand's whole event log. One statement alone in this file on purpose: Prisma sends a
-- migration as one script, Postgres runs a script of several statements as one implicit transaction, and CREATE INDEX
-- CONCURRENTLY refuses that. Alone, it builds without blocking the agents' writes to "AgentEvent".
-- If the build fails it leaves an INVALID index, which IF NOT EXISTS would then skip: drop it first
-- (DROP INDEX CONCURRENTLY "AgentEvent_entityType_entityId_idx"), run prisma migrate resolve --rolled-back
-- 20261204100000_agent_event_entity_index, then migrate deploy again.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "AgentEvent_entityType_entityId_idx" ON "AgentEvent"("entityType", "entityId");
