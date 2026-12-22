-- The Business Profile sync (server/data/google-business-sync.ts): its data-source kind and the 28-day review copy.
-- Additive only. Nothing writes the kind or the table while GOOGLE_BUSINESS_SYNC_ENABLED is off; code from before it
-- lists data sources by its own known kinds, so it never reads a row of the new one.
-- The foreign key briefly locks "Brand": it gives up after 5 s rather than hold up the site (this file only). The file
-- is one transaction, so a timeout leaves nothing behind: `prisma migrate resolve --rolled-back
-- 20261222100100_google_business_sync`, then deploy again.
SET LOCAL lock_timeout = '5s';

ALTER TYPE "DataSourceKind" ADD VALUE 'GOOGLE_BUSINESS';

CREATE TABLE "GoogleReview" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "brandId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "reviewId" TEXT NOT NULL,
    "rating" INTEGER,
    "createTime" TIMESTAMP(3) NOT NULL,
    "updateTime" TIMESTAMP(3) NOT NULL,
    "alertedAt" TIMESTAMP(3),
    "replied" BOOLEAN NOT NULL DEFAULT false,
    "replyUpdateTime" TIMESTAMP(3),
    "replyState" TEXT,

    CONSTRAINT "GoogleReview_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "GoogleReview_updateTime_idx" ON "GoogleReview"("updateTime");

CREATE UNIQUE INDEX "GoogleReview_brandId_locationId_reviewId_key" ON "GoogleReview"("brandId", "locationId", "reviewId");

ALTER TABLE "GoogleReview" ADD CONSTRAINT "GoogleReview_brandId_workspaceId_fkey" FOREIGN KEY ("brandId", "workspaceId") REFERENCES "Brand"("id", "workspaceId") ON DELETE CASCADE ON UPDATE CASCADE;
