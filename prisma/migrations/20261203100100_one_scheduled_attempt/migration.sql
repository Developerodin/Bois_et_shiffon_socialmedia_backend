-- At most one booking per post: one SCHEDULED attempt per content item. schedulePublication refuses a scheduled post
-- under the item's lock and Move swaps the attempt in one transaction; this makes a second booking impossible even
-- for a code path that forgets. Partial: past attempts (cancelled, failed, published) are any number.
CREATE UNIQUE INDEX "PublicationAttempt_one_scheduled_per_item" ON "PublicationAttempt" ("contentItemId") WHERE status = 'SCHEDULED';
