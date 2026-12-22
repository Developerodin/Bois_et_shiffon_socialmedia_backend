-- An index for the daily prune of one source's old days (server/jobs/runner.ts pruneBusinessProfile: source and day
-- only, which the primary key, led by brandId, doesn't serve). Additive: a server from before it doesn't notice.
-- Building it blocks writes to "AnalyticsDay" for the moment it takes (a small table); it gives up after 5 s.
SET LOCAL lock_timeout = '5s';

CREATE INDEX "AnalyticsDay_source_day_idx" ON "AnalyticsDay"("source", "day");
