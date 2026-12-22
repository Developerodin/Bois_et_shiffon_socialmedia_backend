-- Purge before rolling the code back past the Business Profile sync (20261222100000_review_alert_kind,
-- 20261222100100_google_business_sync). Older code prunes none of these rows, so without this Google content would be
-- kept past Google's 30 days, and it fails on a GOOGLE_BUSINESS source's job. Run it on the database the old code
-- will use, with the owner's yes, after GOOGLE_BUSINESS_SYNC_ENABLED is off everywhere and before the old code
-- deploys: psql -v ON_ERROR_STOP=1 -f <this file>. One transaction.
-- The table and the enum values stay (Postgres can't drop an enum value; old code never reads the table), so the
-- migrations stay recorded and a later deploy of this code needs no migration.
BEGIN;
DELETE FROM "GoogleReview";
DELETE FROM "AnalyticsDay" WHERE source = 'business-profile';
DELETE FROM "Notification" WHERE kind = 'REVIEW_ALERT';
DELETE FROM "Job" WHERE type = 'data.sync' AND status IN ('PENDING', 'RUNNING') AND payload->>'kind' = 'GOOGLE_BUSINESS';
DELETE FROM "DataSource" WHERE kind = 'GOOGLE_BUSINESS';
-- The reply audit keeps who and when; the review id and the reply's text go (as the daily prune does after 29 days).
UPDATE "AuditEvent" SET metadata = metadata - 'reviewId' - 'comment'
  WHERE action = 'google.review.replied' AND (metadata ? 'reviewId' OR metadata ? 'comment');
COMMIT;
