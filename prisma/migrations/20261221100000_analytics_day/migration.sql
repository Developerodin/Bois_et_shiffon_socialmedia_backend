-- One row per brand, source, outside account and provider day (server/data/analytics-days.ts). A new, empty table:
-- nothing existing changes, and a server from before it doesn't read it.
-- The foreign key briefly locks "Brand": it gives up after 5 s rather than hold up the site (this file only).
SET LOCAL lock_timeout = '5s';

CREATE TABLE "AnalyticsDay" (
    "workspaceId" TEXT NOT NULL,
    "brandId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "readAt" TIMESTAMP(3) NOT NULL,
    "data" JSONB NOT NULL,

    CONSTRAINT "AnalyticsDay_pkey" PRIMARY KEY ("brandId", "source", "accountId", "day")
);

ALTER TABLE "AnalyticsDay" ADD CONSTRAINT "AnalyticsDay_brandId_workspaceId_fkey" FOREIGN KEY ("brandId", "workspaceId") REFERENCES "Brand"("id", "workspaceId") ON DELETE CASCADE ON UPDATE CASCADE;
