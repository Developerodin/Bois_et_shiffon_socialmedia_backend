-- The post's planned date when an approval (or another decision) was made, so the approval says what date it was given
-- for. Nullable with no default: existing decisions keep NULL (decided before this was kept), and an older server, whose
-- inserts and selects name their columns, ignores it.
ALTER TABLE "ApprovalDecision" ADD COLUMN "scheduledFor" TIMESTAMP(3);
