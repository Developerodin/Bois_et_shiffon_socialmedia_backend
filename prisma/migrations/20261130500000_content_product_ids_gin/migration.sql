-- The calendar's product filter: GET content?product= reads "productIds" && ARRAY[...] (Prisma hasSome).
-- One statement alone in this file on purpose: Prisma sends a migration as one script, and Postgres runs a script of
-- several statements as one implicit transaction, which CREATE INDEX CONCURRENTLY refuses. Alone, it runs outside a
-- transaction block and never blocks writes to "ContentItem" while it builds.
-- If the build fails it leaves an INVALID index, which IF NOT EXISTS would then skip: drop it first
-- (DROP INDEX CONCURRENTLY "ContentItem_productIds_idx"), run prisma migrate resolve --rolled-back
-- 20261130500000_content_product_ids_gin, then migrate deploy again.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "ContentItem_productIds_idx" ON "ContentItem" USING GIN ("productIds");
