-- The review replies' notice kind (drafts waiting, drafts that couldn't be written). Its own migration and unused here:
-- Postgres can't use an enum value in the transaction that adds it. Code from before it never selects the kind.
ALTER TYPE "NotificationKind" ADD VALUE 'REVIEW_REPLY';
