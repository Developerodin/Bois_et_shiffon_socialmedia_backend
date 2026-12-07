-- Google Ads reports conversions as a double: purchases become a decimal (Meta's whole numbers convert losslessly).
-- Rewrites AdDay under an ACCESS EXCLUSIVE lock (a few thousand rows: well under a second). Run with the deploy.
ALTER TABLE "AdDay" ALTER COLUMN "purchases" TYPE DECIMAL(12,2) USING "purchases"::numeric;

-- The reads filter (brandId, platform, day) without accountId.
CREATE INDEX "AdDay_brandId_platform_day_idx" ON "AdDay"("brandId", "platform", "day");
