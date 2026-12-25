-- The notice kind for something that happened on a post, first for messages. Its own migration and unused here:
-- Postgres can't use an enum value in the transaction that adds it. Code from before it never selects the kind.
ALTER TYPE "NotificationKind" ADD VALUE 'POST_NOTICE';
